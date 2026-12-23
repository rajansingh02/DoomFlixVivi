
import { api, db } from 'sdk';
import { uploadSessions } from '../schema.js';
import { and, desc, eq, inArray, or } from 'sdk/db';

export const OPERATION_RECOVERY_DELAY_SECONDS = 300;

export async function createUploadSession({
  mode,
  ownerUserId,
  ownerChatId,
  seriesId,
  sectionId,
}) {
  if (!['add', 'replace', 'append'].includes(mode)) {
    throw new Error('Invalid upload session mode.');
  }

  if (
    !Number.isSafeInteger(ownerUserId) ||
    !Number.isSafeInteger(ownerChatId) ||
    !Number.isSafeInteger(seriesId) ||
    !Number.isSafeInteger(sectionId)
  ) {
    throw new Error('Session IDs must be safe integers.');
  }

  const blockingSession = await findBlockingUploadSession(ownerUserId);

  if (blockingSession) {
    throw new Error(
      `Upload session ${blockingSession.id} is already active or awaiting review.`,
    );
  }

  const [session] = await db
    .insert(uploadSessions)
    .values({
      mode,
      status: 'uploading',
      ownerUserId,
      ownerChatId,
      seriesId,
      sectionId,
    })
    .returning()
    .run();

  let progressMessage;
  try {
    progressMessage = await api.sendMessage({
      chat_id: ownerChatId,
      text:
        '📥 Upload started\n\n' +
        'I will send a separate reply after each file is saved. Send /done after all files have a reply.',
    });
  } catch (error) {
    console.warn(
      'Upload session was created, but its progress message could not be sent.',
      error,
    );
    return session;
  }

  let currentSession = session;
  try {
    const result = await db.run(
      `UPDATE upload_sessions
       SET progress_message_id = :messageId
       WHERE id = :sessionId
         AND owner_user_id = :ownerUserId
         AND progress_message_id IS NULL`,
      {
        ':messageId': progressMessage.message_id,
        ':sessionId': session.id,
        ':ownerUserId': ownerUserId,
      },
    );

    if (result.rowsAffected === 1) {
      return { ...session, progressMessageId: progressMessage.message_id };
    }

    currentSession = await getUploadSession(session.id, ownerUserId);
  } catch (error) {
    console.warn(
      'Upload session exists, but its progress message could not be saved.',
      error,
    );
  }

  if (
    Number.isSafeInteger(currentSession?.progressMessageId) &&
    currentSession.progressMessageId > 0
  ) {
    try {
      await api.deleteMessage({
        chat_id: ownerChatId,
        message_id: progressMessage.message_id,
      });
    } catch (error) {
      console.warn(
        'Could not remove a duplicate upload progress message.',
        error,
      );
    }

    return currentSession;
  }

  try {
    await api.deleteMessage({
      chat_id: ownerChatId,
      message_id: progressMessage.message_id,
    });
  } catch (error) {
    console.warn(
      'Could not remove an unattached upload progress message.',
      error,
    );
  }

  return currentSession ?? session;
}

export async function findActiveUploadSession(ownerUserId) {
  return await db
    .select()
    .from(uploadSessions)
    .where(
      and(
        eq(uploadSessions.ownerUserId, ownerUserId),
        eq(uploadSessions.status, 'uploading'),
      ),
    )
    .orderBy(desc(uploadSessions.id))
    .limit(1)
    .get();
}

export async function beginUploadCopy(sessionId, ownerUserId) {
  const result = await db.run(
    `UPDATE upload_sessions
     SET in_flight_uploads = in_flight_uploads + 1,
         updated_at = :now
     WHERE id = :sessionId
       AND owner_user_id = :ownerUserId
       AND status = 'uploading'`,
    {
      ':now': Math.floor(Date.now() / 1000),
      ':sessionId': sessionId,
      ':ownerUserId': ownerUserId,
    },
  );

  return result.rowsAffected === 1;
}

export async function finishUploadCopy(sessionId, ownerUserId) {
  const result = await db.run(
    `UPDATE upload_sessions
     SET in_flight_uploads = MAX(in_flight_uploads - 1, 0),
         updated_at = :now
     WHERE id = :sessionId
       AND owner_user_id = :ownerUserId`,
    {
      ':now': Math.floor(Date.now() / 1000),
      ':sessionId': sessionId,
      ':ownerUserId': ownerUserId,
    },
  );

  if (result.rowsAffected !== 1) {
    throw new Error('Could not release the active upload processing slot.');
  }
}

export async function reserveUploadAcknowledgement(sessionId, ownerUserId) {
  const now = Date.now();
  const result = await db.run(
    `UPDATE upload_sessions
     SET acknowledgement_next_at =
           MAX(
             CASE
               WHEN acknowledgement_next_at IS NULL THEN :now
               WHEN acknowledgement_next_at < 1000000000000
                 THEN acknowledgement_next_at * 1000
               ELSE acknowledgement_next_at
             END,
             :now
           ) + 1100
     WHERE id = :sessionId
       AND owner_user_id = :ownerUserId
     RETURNING acknowledgement_next_at - 1100 AS sendAt`,
    {
      ':now': now,
      ':sessionId': sessionId,
      ':ownerUserId': ownerUserId,
    },
  );

  if (result.rowsAffected !== 1 || !result.rows[0]) {
    throw new Error('Could not schedule the file acknowledgment.');
  }

  return result.rows[0].sendAt;
}

export async function setUploadSessionToReviewIfIdle(
  sessionId,
  ownerUserId,
) {
  return await db.run(
    `UPDATE upload_sessions
     SET status = 'review',
         updated_at = :now
     WHERE id = :sessionId
       AND owner_user_id = :ownerUserId
       AND status = 'uploading'
       AND in_flight_uploads = 0`,
    {
      ':now': Math.floor(Date.now() / 1000),
      ':sessionId': sessionId,
      ':ownerUserId': ownerUserId,
    },
  );
}

export async function ensureUploadProgressMessage(session) {
  if (
    Number.isSafeInteger(session.progressMessageId) &&
    session.progressMessageId > 0
  ) {
    return session;
  }

  const progressMessage = await api.sendMessage({
    chat_id: session.ownerChatId,
    text:
      '📥 Upload started\n\n' +
      'I will send a separate reply after each file is saved. Send /done after all files have a reply.',
  });
  let result;
  try {
    result = await db.run(
      `UPDATE upload_sessions
       SET progress_message_id = :messageId
       WHERE id = :sessionId
         AND owner_user_id = :ownerUserId
         AND status NOT IN ('confirmed', 'discarded')
         AND progress_message_id IS NULL`,
      {
        ':messageId': progressMessage.message_id,
        ':sessionId': session.id,
        ':ownerUserId': session.ownerUserId,
      },
    );
  } catch (error) {
    try {
      await api.deleteMessage({
        chat_id: session.ownerChatId,
        message_id: progressMessage.message_id,
      });
    } catch (cleanupError) {
      console.warn(
        'Could not remove a progress message after a database error.',
        cleanupError,
      );
    }

    throw error;
  }

  if (result.rowsAffected === 1) {
    return { ...session, progressMessageId: progressMessage.message_id };
  }

  const currentSession = await getUploadSession(
    session.id,
    session.ownerUserId,
  );

  try {
    await api.deleteMessage({
      chat_id: session.ownerChatId,
      message_id: progressMessage.message_id,
    });
  } catch (error) {
    console.warn(
      'Could not remove a duplicate upload progress message.',
      error,
    );
  }

  if (
    Number.isSafeInteger(currentSession?.progressMessageId) &&
    currentSession.progressMessageId > 0
  ) {
    return currentSession;
  }

  throw new Error('Could not attach a progress message to the upload session.');
}

export async function findReviewUploadSession(ownerUserId) {
  return await db
    .select()
    .from(uploadSessions)
    .where(
      and(
        eq(uploadSessions.ownerUserId, ownerUserId),
        inArray(uploadSessions.status, ['review', 'publishing', 'discarding']),
      ),
    )
    .orderBy(desc(uploadSessions.id))
    .limit(1)
    .get();
}

export async function findBlockingUploadSession(ownerUserId) {
  return await db
    .select()
    .from(uploadSessions)
    .where(
      and(
        eq(uploadSessions.ownerUserId, ownerUserId),
        or(
          eq(uploadSessions.status, 'uploading'),
          eq(uploadSessions.status, 'review'),
          eq(uploadSessions.status, 'publishing'),
          eq(uploadSessions.status, 'discarding'),
        ),
      ),
    )
    .orderBy(desc(uploadSessions.id))
    .limit(1)
    .get();
}

export async function getUploadSession(sessionId, ownerUserId) {
  return await db
    .select()
    .from(uploadSessions)
    .where(
      and(
        eq(uploadSessions.id, sessionId),
        eq(uploadSessions.ownerUserId, ownerUserId),
      ),
    )
    .get();
}

export async function setUploadSessionStatus(
  sessionId,
  ownerUserId,
  status,
) {
  if (!['uploading', 'review', 'confirmed', 'discarded'].includes(status)) {
    throw new Error('Invalid upload session status.');
  }

  const result = await db
    .update(uploadSessions)
    .set({
      status,
      updatedAt: Math.floor(Date.now() / 1000),
    })
    .where(
      and(
        eq(uploadSessions.id, sessionId),
        eq(uploadSessions.ownerUserId, ownerUserId),
        eq(uploadSessions.status, 'uploading'),
      ),
    )
    .run();

  return result;
}
