import { db } from 'sdk';
import { and, asc, eq, ne } from 'sdk/db';
import { episodes, sections, uploadFailures } from '../schema.js';
import { getUploadSession } from './sessions.js';
import { parseEpisodeNumber } from './catalog.js';

function normalizeEpisodeNumber(value) {
  if (value == null || !/^\d+$/.test(String(value))) {
    return null;
  }

  return String(Number(value));
}

// vault_message_id = 0 means "received, not yet copied to the vault".
export async function recordPendingEpisode({
  sessionId,
  ownerUserId,
  fileName,
  vaultChatId,
  uploadOrder,
}) {
  const parsed = parseEpisodeNumber(fileName);
  const params = {
    ':sessionId': sessionId,
    ':ownerUserId': ownerUserId,
    ':fileName': fileName.trim(),
    ':episodeNumber': parsed?.episodeNumber ?? null,
    ':vaultChatId': vaultChatId,
    ':uploadOrder': uploadOrder,
  };
  const result = await db.run(
    `INSERT INTO episodes (
       section_id, session_id, file_name, episode_number,
       vault_chat_id, vault_message_id, upload_order, published
     )
     SELECT section_id, id, :fileName, :episodeNumber,
            :vaultChatId, 0, :uploadOrder, 0
     FROM upload_sessions
     WHERE id = :sessionId
       AND owner_user_id = :ownerUserId
       AND status = 'uploading'
       AND NOT EXISTS (
         SELECT 1 FROM episodes
         WHERE session_id = :sessionId AND upload_order = :uploadOrder
       )`,
    params,
  );

  if (result.rowsAffected === 1) return;

  // Telegram may redeliver an update; an existing row is fine.
  const existing = await db
    .select({ id: episodes.id })
    .from(episodes)
    .where(
      and(
        eq(episodes.sessionId, sessionId),
        eq(episodes.uploadOrder, uploadOrder),
      ),
    )
    .get();

  if (!existing) {
    throw new Error('The upload was stopped before this file could be saved.');
  }
}

export async function analyzeUploadSession(sessionId, ownerUserId) {
  const session = await getUploadSession(sessionId, ownerUserId);

  if (!session) {
    throw new Error('Upload session not found.');
  }

  const rows = await db
    .select({
      fileName: episodes.fileName,
      episodeNumber: episodes.episodeNumber,
      uploadOrder: episodes.uploadOrder,
    })
    .from(episodes)
    .where(eq(episodes.sessionId, sessionId))
    .orderBy(asc(episodes.uploadOrder), asc(episodes.id))
    .all();

  const section = await db
    .select({ seasonNumber: sections.seasonNumber })
    .from(sections)
    .where(eq(sections.id, session.sectionId))
    .get();

  if (!section) {
    throw new Error('The target season and quality section was not found.');
  }

  // Only append sessions need collision checks against existing episodes.
  const publishedEpisodes =
    session.mode === 'append'
      ? await db
          .select({
            episodeNumber: episodes.episodeNumber,
            fileName: episodes.fileName,
          })
          .from(episodes)
          .where(
            and(
              eq(episodes.sectionId, session.sectionId),
              eq(episodes.published, true),
              ne(episodes.sessionId, sessionId),
            ),
          )
          .all()
      : [];

  const publishedEpisodeNumbers = new Set();

  for (const episode of publishedEpisodes) {
    const number =
      episode.episodeNumber ??
      parseEpisodeNumber(episode.fileName)?.episodeNumber;

    const normalized = normalizeEpisodeNumber(number);

    if (normalized !== null) {
      publishedEpisodeNumbers.add(normalized);
    }
  }

  const seenNames = new Set();
  const seenEpisodeNumbers = new Set();

  const reviewed = rows.map((episode) => {
    const reviewFlags = [];
    const normalizedName = episode.fileName
      .normalize('NFKC')
      .toLowerCase()
      .trim();

    const parsed = parseEpisodeNumber(episode.fileName);

    if (!parsed) {
      reviewFlags.push('unrecognized_episode_number');
    } else {
      if (
        parsed.seasonNumber != null &&
        parsed.seasonNumber !== section.seasonNumber
      ) {
        reviewFlags.push('season_mismatch');
      }

      const normalizedNumber = normalizeEpisodeNumber(
        parsed.episodeNumber,
      );

      if (
        normalizedNumber !== null &&
        seenEpisodeNumbers.has(normalizedNumber)
      ) {
        reviewFlags.push('duplicate_episode_number');
      }

      if (
        normalizedNumber !== null &&
        publishedEpisodeNumbers.has(normalizedNumber)
      ) {
        reviewFlags.push('duplicate_episode_number_existing');
      }

      if (normalizedNumber !== null) {
        seenEpisodeNumbers.add(normalizedNumber);
      }
    }

    if (seenNames.has(normalizedName)) {
      reviewFlags.push('duplicate_filename');
    }

    seenNames.add(normalizedName);

    return {
      ...episode,
      reviewFlags,
    };
  });

  return {
    sessionId,
    totalEpisodes: reviewed.length,
    episodes: reviewed,
    needsReview: reviewed.some(
      (episode) => episode.reviewFlags.length > 0,
    ),
  };
}

export async function getUploadSessionProgress(sessionId) {
  return await db
    .select({
      fileName: episodes.fileName,
      episodeNumber: episodes.episodeNumber,
      uploadOrder: episodes.uploadOrder,
    })
    .from(episodes)
    .where(eq(episodes.sessionId, sessionId))
    .orderBy(asc(episodes.uploadOrder), asc(episodes.id))
    .all();
}

export async function recordUploadFailure({
  sessionId,
  fileName,
  sourceMessageId,
  reason,
}) {
  await db.run(
    `INSERT INTO upload_failures (
       session_id,
       file_name,
       source_message_id,
       reason
     )
     VALUES (
       :sessionId,
       :fileName,
       :sourceMessageId,
       :reason
     )
     ON CONFLICT (session_id, source_message_id)
     DO UPDATE SET
       file_name = excluded.file_name,
       reason = excluded.reason`,
    {
      ':sessionId': sessionId,
      ':fileName': fileName.trim(),
      ':sourceMessageId': sourceMessageId,
      ':reason': reason,
    },
  );
}

export async function getUnresolvedUploadFailures(
  sessionId,
  existingSavedEpisodes,
) {
  const [failures, savedEpisodes] = await Promise.all([
    db
      .select({
        fileName: uploadFailures.fileName,
        sourceMessageId: uploadFailures.sourceMessageId,
        reason: uploadFailures.reason,
      })
      .from(uploadFailures)
      .where(eq(uploadFailures.sessionId, sessionId))
      .orderBy(asc(uploadFailures.sourceMessageId))
      .all(),
    existingSavedEpisodes
      ? Promise.resolve(existingSavedEpisodes)
      : db
          .select({ fileName: episodes.fileName })
          .from(episodes)
          .where(eq(episodes.sessionId, sessionId))
          .all(),
  ]);
  const savedNames = new Set(
    savedEpisodes.map((episode) => episode.fileName.trim()),
  );

  return failures.filter((failure) => !savedNames.has(failure.fileName.trim()));
}
