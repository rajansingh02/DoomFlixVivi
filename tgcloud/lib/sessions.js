
import { db } from 'sdk';
import { uploadSessions } from '../schema.js';
import { and, desc, eq, inArray, or } from 'sdk/db';

export const OPERATION_RECOVERY_DELAY_SECONDS = 300;
const UPLOAD_ACKNOWLEDGEMENT_INTERVAL_MS = 1100;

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

  return session;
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

export async function reserveUploadAcknowledgementTime(
  sessionId,
  ownerUserId,
  notBefore = Date.now(),
) {
  if (
    !Number.isSafeInteger(sessionId) ||
    !Number.isSafeInteger(ownerUserId) ||
    !Number.isSafeInteger(notBefore)
  ) {
    throw new Error('Invalid upload acknowledgement identifiers.');
  }

  const earliest = Math.max(Date.now(), notBefore);
  const result = await db.run(
    `UPDATE upload_sessions
     SET acknowledgement_next_at =
       CASE
         WHEN acknowledgement_next_at IS NULL
           OR acknowledgement_next_at + :interval <= :earliest
           THEN :earliest
         ELSE acknowledgement_next_at + :interval
       END
     WHERE id = :sessionId
       AND owner_user_id = :ownerUserId
       AND status NOT IN ('discarding', 'discarded')
     RETURNING acknowledgement_next_at`,
    {
       ':earliest': earliest,
      ':interval': UPLOAD_ACKNOWLEDGEMENT_INTERVAL_MS,
      ':sessionId': sessionId,
      ':ownerUserId': ownerUserId,
    },
  );

  const acknowledgementNextAt =
    result.rows[0]?.acknowledgement_next_at;

  if (
    result.rowsAffected !== 1 ||
    !Number.isSafeInteger(acknowledgementNextAt)
  ) {
    throw new Error('Could not reserve an upload acknowledgement time.');
  }

  return acknowledgementNextAt;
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
