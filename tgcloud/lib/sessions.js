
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
        'Send your files, then /done to save them.',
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
       AND NOT EXISTS (
         SELECT 1 FROM episodes
         WHERE session_id = :sessionId AND vault_message_id = 0
       )`,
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
      'Send your files, then /done to save them.',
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
