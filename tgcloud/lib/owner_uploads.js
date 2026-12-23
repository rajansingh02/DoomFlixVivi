import { api, BotApiError } from 'sdk';
import { isOwner, isVaultConfigured, VAULT_CHAT_ID } from './config.js';
import {
  findBlockingUploadSession,
  findActiveUploadSession,
  beginUploadCopy,
  finishUploadCopy,
  getUploadSession,
  setUploadSessionToReviewIfIdle,
} from './sessions.js';
import {
  analyzeUploadSession,
  getUnresolvedUploadFailures,
  recordUploadFailure,
  recordCopiedEpisode,
} from './episodes.js';
import { updateUploadProgressMessage } from './upload_progress.js';

const MAX_COPY_ATTEMPTS = 4;

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function getErrorDescription(error) {
  const description =
    typeof error?.description === 'string'
      ? error.description
      : typeof error?.message === 'string'
        ? error.message
        : 'Unknown Telegram API error';

  return description.replace(/\s+/g, ' ').slice(0, 250);
}

async function copyMessageWithRetry(params, sourceMessageId) {
  for (let attempt = 1; attempt <= MAX_COPY_ATTEMPTS; attempt += 1) {
    try {
      return await api.copyMessage(params);
    } catch (error) {
      if (
        !(error instanceof BotApiError) ||
        error.code !== 429 ||
        attempt === MAX_COPY_ATTEMPTS
      ) {
        throw error;
      }

      const retryAfter = Number(error.parameters?.retry_after);
      if (!Number.isFinite(retryAfter) || retryAfter <= 0) {
        throw error;
      }

      const stagger = ((sourceMessageId % 7) + 1) * 125;
      await wait(Math.ceil(retryAfter * 1000) + stagger);
    }
  }

  throw new Error('Vault copy retry limit reached.');
}

function getEpisodeMedia(message) {
  if (message.document) {
    return {
      fileName: message.document.file_name,
      type: 'document',
    };
  }

  if (message.audio) {
    return {
      fileName: message.audio.file_name,
      type: 'audio',
    };
  }

  if (message.video) {
    return {
      fileName: message.video.file_name || message.caption?.trim() || null,
      type: 'video',
    };
  }

  if (message.animation) {
    return {
      fileName: message.animation.file_name || message.caption?.trim() || null,
      type: 'animation',
    };
  }

  return null;
}

export async function handleOwnerEpisodeUpload(message) {
  const userId = message.from?.id;
  const chat = message.chat;

  if (
    !userId ||
    !chat ||
    chat.type !== 'private' ||
    !isOwner(userId)
  ) {
    return false;
  }

  const session = await findActiveUploadSession(userId);
  const media = getEpisodeMedia(message);

  if (!session || session.ownerChatId !== chat.id) {
    if (media) {
      const blockingSession = await findBlockingUploadSession(userId);

      if (blockingSession) {
        const statusMessage =
          blockingSession.ownerChatId !== chat.id
            ? 'An upload is active in another private chat. Send this file there.'
            : blockingSession.status === 'review'
              ? 'This batch is no longer accepting files. Review it or send /discard before starting another upload.'
              : blockingSession.status === 'publishing'
                ? 'This batch is being published and cannot accept more files.'
                : blockingSession.status === 'discarding'
                  ? 'This batch is being discarded and cannot accept more files. Retry /discard after the recovery delay if cleanup was interrupted.'
                  : 'This upload is active in another workflow state. Send /stop to close it safely.';

        await api.sendMessage({
          chat_id: chat.id,
          text: statusMessage,
        });
        return true;
      }
    }

    return false;
  }

  if (!media) {
    return false;
  }

  if (!isVaultConfigured()) {
    await api.sendMessage({
      chat_id: chat.id,
      text:
        'The private vault channel is not configured yet. ' +
        'Ask the bot owner to configure VAULT_CHAT_ID before uploading episodes.',
    });

    return true;
  }

  if (!media.fileName) {
    await api.sendMessage({
      chat_id: chat.id,
      text:
        'I could not identify this file name reliably. ' +
        'Please resend it as a document with its original filename, ' +
        'so episode numbering can be reviewed correctly.',
    });

    return true;
  }

  const claimed = await beginUploadCopy(session.id, userId);
  if (!claimed) {
    await api.sendMessage({
      chat_id: chat.id,
      text:
        `This file (${media.fileName}) was not saved because the batch is closing. ` +
        'Finish reviewing the current batch, then resend it in a new upload if it is missing.',
    });
    return true;
  }

  let progressWarning;
  let saved = false;

  try {
    try {
      const copiedMessage = await copyMessageWithRetry(
        {
          chat_id: VAULT_CHAT_ID,
          from_chat_id: chat.id,
          message_id: message.message_id,
        },
        message.message_id,
      );

      try {
        await recordCopiedEpisode({
          sessionId: session.id,
          ownerUserId: userId,
          fileName: media.fileName,
          vaultChatId: VAULT_CHAT_ID,
          vaultMessageId: copiedMessage.message_id,
          uploadOrder: message.message_id,
        });
        saved = true;
      } catch (error) {
        let cleanupSucceeded = false;

        try {
          await api.deleteMessage({
            chat_id: VAULT_CHAT_ID,
            message_id: copiedMessage.message_id,
          });
          cleanupSucceeded = true;
        } catch (cleanupError) {
          console.warn(
            'Could not remove a vault copy after its metadata write failed.',
            cleanupError,
          );
        }

        const reason = getErrorDescription(error);
        try {
          await recordUploadFailure({
            sessionId: session.id,
            fileName: media.fileName,
            sourceMessageId: message.message_id,
            reason: `Episode metadata could not be saved: ${reason}`,
          });
        } catch (failureError) {
          console.error(
            'Could not record the failed episode upload.',
            failureError,
          );
        }

        progressWarning = cleanupSucceeded
          ? `Could not save ${media.fileName}: its vault copy was removed after a database error.`
          : `Could not save ${media.fileName}: metadata failed and the vault copy may be untracked.`;
        console.warn('Episode metadata could not be saved.', error);
      }
    } catch (error) {
      const reason = getErrorDescription(error);
      try {
        await recordUploadFailure({
          sessionId: session.id,
          fileName: media.fileName,
          sourceMessageId: message.message_id,
          reason,
        });
      } catch (failureError) {
        console.error(
          'Could not record the failed episode upload.',
          failureError,
        );
      }

      progressWarning = `Could not copy ${media.fileName}: ${reason}`;
    }
  } finally {
    let completion;
    try {
      completion = await finishUploadCopy(session.id, userId, saved);
    } catch (error) {
      progressWarning ??=
        'The upload processing state could not be updated. Use /stop if the batch remains stuck.';
      console.error(
        'Could not release the active upload processing slot.',
        error,
      );
    }

    let shouldUpdateProgress = Boolean(progressWarning);
    shouldUpdateProgress ||=
      completion?.inFlightUploads === 0 ||
      (saved && completion?.savedUploads % 5 === 0);

    if (shouldUpdateProgress) {
      try {
        await updateUploadProgressMessage(session, 'uploading', progressWarning);
      } catch (error) {
        console.warn(
          'Episode processing finished, but the upload progress message could not be updated.',
          error,
        );
      }
    }
  }

  return true;
}

export async function handleOwnerUploadCommand(message) {
  const userId = message.from?.id;
  const chat = message.chat;
  const text = message.text?.trim();

  if (
    !userId ||
    !chat ||
    chat.type !== 'private' ||
    !isOwner(userId) ||
    !text ||
    !/^\/done(?:@\w+)?$/i.test(text)
  ) {
    return false;
  }

  const session = await findActiveUploadSession(userId);

  if (!session || session.ownerChatId !== chat.id) {
    await api.sendMessage({
      chat_id: chat.id,
      text: 'There is no active episode upload session to finish.',
    });

    return true;
  }

  try {
    let currentSession = await getUploadSession(session.id, userId);
    if (currentSession?.inFlightUploads > 0) {
      try {
        await updateUploadProgressMessage(session);
      } catch (error) {
        console.warn(
          'Could not refresh upload progress while files are processing.',
          error,
        );
      }

      await api.sendMessage({
        chat_id: chat.id,
        text:
          `${currentSession.inFlightUploads} file(s) are still being copied or saved. ` +
          'This batch is still open; wait for the progress card to update, then retry /done.',
      });
      return true;
    }

    const failures = await getUnresolvedUploadFailures(session.id);
    if (failures.length > 0) {
      try {
        await updateUploadProgressMessage(session);
      } catch (error) {
        console.warn(
          'Could not refresh upload progress with failed files.',
          error,
        );
      }

      const failedFiles = failures
        .slice(0, 10)
        .map((failure) => `• ${failure.fileName}: ${failure.reason}`)
        .join('\n');
      const remaining = failures.length - Math.min(failures.length, 10);

      await api.sendMessage({
        chat_id: chat.id,
        text:
          `${failures.length} file(s) have not been saved. The batch is still open; ` +
          'resend the listed files before using /done. Use /stop only if you ' +
          'intentionally want to review the saved subset.\n\n' +
          failedFiles +
          (remaining > 0 ? `\n…and ${remaining} more failed file(s).` : ''),
      });
      return true;
    }

    const review = await analyzeUploadSession(session.id, userId);

    if (review.totalEpisodes === 0) {
      await api.sendMessage({
        chat_id: chat.id,
        text: 'No episodes have been uploaded yet. Send the files before using /done.',
      });

      return true;
    }

    const finalized = await setUploadSessionToReviewIfIdle(session.id, userId);
    if (finalized.rowsAffected !== 1) {
      currentSession = await getUploadSession(session.id, userId);
      if (
        currentSession?.status === 'uploading' &&
        currentSession.inFlightUploads > 0
      ) {
        await api.sendMessage({
          chat_id: chat.id,
          text:
            `${currentSession.inFlightUploads} file(s) started processing while /done was running. ` +
            'The batch is still open; wait for the progress card to update, then retry /done.',
        });
      } else {
        await api.sendMessage({
          chat_id: chat.id,
          text:
            'The upload batch changed state while /done was running. ' +
            'Check the progress card and try again.',
        });
      }
      return true;
    }

    try {
      await updateUploadProgressMessage(session, 'review');
    } catch (error) {
      console.warn(
        'Upload review was ready, but its progress message could not be updated.',
        error,
      );
    }

    const flagged = review.episodes.filter(
      (episode) => episode.reviewFlags.length > 0,
    );

    const preview = review.episodes.slice(0, 15).map((episode, index) => {
      const number = episode.episodeNumber
        ? `Episode ${episode.episodeNumber}`
        : 'Episode number unknown';

      const flags = episode.reviewFlags.length
        ? ` ⚠️ ${episode.reviewFlags.join(', ')}`
        : '';

      return `${index + 1}. ${number} — ${episode.fileName}${flags}`;
    });

    const remaining = review.totalEpisodes - preview.length;

    await api.sendMessage({
      chat_id: chat.id,
      text:
        `Upload batch ready for review.\n\n` +
        `Series ID: ${session.seriesId}\n` +
        `Section ID: ${session.sectionId}\n` +
        `Session ID: ${session.id}\n` +
        `Episodes: ${review.totalEpisodes}\n` +
        `Files requiring review: ${flagged.length}\n\n` +
        preview.join('\n') +
        (remaining > 0 ? `\n…and ${remaining} more file(s).` : '') +
        '\n\nThe series is still unpublished. Next, review the warnings and explicitly confirm or discard this batch.',
    });
  } catch (error) {
    console.error('Could not finish the upload batch.', error);
    await api.sendMessage({
      chat_id: chat.id,
      text: 'Could not finish the upload batch. Please try again.',
    });
  }

  return true;
}