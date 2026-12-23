import { api } from 'sdk';
import { isOwner, isVaultConfigured, VAULT_CHAT_ID } from './config.js';
import {
  findBlockingUploadSession,
  findActiveUploadSession,
  getUploadSession,
  setUploadSessionToReviewIfIdle,
} from './sessions.js';
import {
  analyzeUploadSession,
  getUnresolvedUploadFailures,
  recordPendingEpisode,
} from './episodes.js';
import { updateUploadProgressMessage } from './upload_progress.js';
import { flushUploadsToVault } from './vault.js';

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

  // Only note the file here: one database write. The vault copy is made in bulk
  // at /done, so a big batch never queues up behind Telegram rate limits.
  try {
    await recordPendingEpisode({
      sessionId: session.id,
      ownerUserId: userId,
      fileName: media.fileName,
      vaultChatId: VAULT_CHAT_ID,
      uploadOrder: message.message_id,
    });
  } catch (error) {
    console.error('Could not record the upload.', error);
    await api.sendMessage({
      chat_id: chat.id,
      text: `❌ Not saved: ${media.fileName}\nPlease send it again.`,
      reply_to_message_id: message.message_id,
      allow_sending_without_reply: true,
    });
    return true;
  }

  // A reaction is a light receipt. If Telegram refuses it, the file is still recorded.
  try {
    await api.setMessageReaction({
      chat_id: chat.id,
      message_id: message.message_id,
      reaction: [{ type: 'emoji', emoji: '👍' }],
    });
  } catch (error) {
    console.warn('Could not react to an uploaded file.', error);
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
    let currentSession;
    const flush = await flushUploadsToVault(session);
    if (!flush.complete) {
      await api.sendMessage({ chat_id: chat.id, text: flush.message });
      return true;
    }

    const failures = await getUnresolvedUploadFailures(session.id);
    if (failures.length > 0) {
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
      if (currentSession?.status === 'uploading') {
        await api.sendMessage({
          chat_id: chat.id,
          text:
            'More files arrived while /done was running. Send /done again.',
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