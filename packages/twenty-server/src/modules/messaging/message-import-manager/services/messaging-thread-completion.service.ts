import { Injectable, Logger } from '@nestjs/common';

import { google } from 'googleapis';
import { isNonEmptyString } from '@sniptt/guards';
import { ILike, In, IsNull, Not } from 'typeorm';
import { MessageFolderImportPolicy } from 'twenty-shared/types';
import { isDefined } from 'twenty-shared/utils';

import { type ConnectedAccountEntity } from 'src/engine/metadata-modules/connected-account/entities/connected-account.entity';
import { type MessageChannelEntity } from 'src/engine/metadata-modules/message-channel/entities/message-channel.entity';
import { WorkspaceOrmManager } from 'src/engine/twenty-orm/workspace-orm.manager';
import { buildSystemAuthContext } from 'src/engine/twenty-orm/utils/build-system-auth-context.util';
import { GoogleOAuth2ClientProvider } from 'src/modules/connected-account/oauth2-client-manager/drivers/google/google-oauth2-client.provider';
import { type MessageChannelMessageAssociationWorkspaceEntity } from 'src/modules/messaging/common/standard-objects/message-channel-message-association.workspace-entity';
import { type MessageParticipantWorkspaceEntity } from 'src/modules/messaging/common/standard-objects/message-participant.workspace-entity';
import { type MessageWorkspaceEntity } from 'src/modules/messaging/common/standard-objects/message.workspace-entity';
import { MESSAGING_GMAIL_EXCLUDED_SYSTEM_LABELS } from 'src/modules/messaging/message-import-manager/drivers/gmail/constants/messaging-gmail-excluded-system-labels.constant';
import { GmailGetMessagesService } from 'src/modules/messaging/message-import-manager/drivers/gmail/services/gmail-get-messages.service';
import { MessagingSaveMessagesAndEnqueueContactCreationService } from 'src/modules/messaging/message-import-manager/services/messaging-save-messages-and-enqueue-contact-creation.service';
import { type OpportunityWorkspaceEntity } from 'src/modules/opportunity/standard-objects/opportunity.workspace-entity';
import { type PersonWorkspaceEntity } from 'src/modules/person/standard-objects/person.workspace-entity';

export type ThreadDiscoveryResult = {
  discoveredThreads: number;
  errors: number;
};

export type ThreadCompletionResult = {
  scannedThreads: number;
  threadsWithMissingMessages: number;
  missingMessages: number;
  importedMessages: number;
  errors: number;
};

// The first few Message-IDs of a thread are the original enquiry and its first
// replies, which both mailboxes received; later ones may exist in only one.
const DISCOVERY_MESSAGE_IDS_PER_THREAD = 3;
const FIND_CHUNK_SIZE = 500;

const CLOSED_OPPORTUNITY_STAGES = ['CLOSED_WON', 'CLOSED_LOST'];
const CONTACT_THREAD_LOOKBACK_DAYS = 180;
const CONTACT_THREADS_PER_HANDLE = 20;

// Gmail meters "units per minute per user"; a burst of thread reads next to
// the regular sync trips it, and the quota comes back after a minute.
const GMAIL_CALL_GAP_MS = 150;
const QUOTA_RETRY_DELAY_MS = 65_000;
const QUOTA_ERROR = /quota|rate ?limit/i;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// Gmail labels the messages that exist when the label is applied, so a reply
// sent afterwards never carries it and never reaches the CRM. If a thread is
// already in the CRM the whole conversation belongs there, so pull in whatever
// the folder policy filtered out.
@Injectable()
export class MessagingThreadCompletionService {
  private readonly logger = new Logger(MessagingThreadCompletionService.name);

  constructor(
    private readonly googleOAuth2ClientProvider: GoogleOAuth2ClientProvider,
    private readonly workspaceOrmManager: WorkspaceOrmManager,
    private readonly gmailGetMessagesService: GmailGetMessagesService,
    private readonly saveMessagesService: MessagingSaveMessagesAndEnqueueContactCreationService,
  ) {}

  async completeThreads({
    workspaceId,
    messageChannel,
    connectedAccount,
    threadExternalIds,
    dryRun,
  }: {
    workspaceId: string;
    messageChannel: MessageChannelEntity;
    connectedAccount: ConnectedAccountEntity;
    threadExternalIds: string[];
    dryRun: boolean;
  }): Promise<ThreadCompletionResult> {
    const result: ThreadCompletionResult = {
      scannedThreads: 0,
      threadsWithMissingMessages: 0,
      missingMessages: 0,
      importedMessages: 0,
      errors: 0,
    };

    const oAuth2Client = await this.googleOAuth2ClientProvider.getClient(
      connectedAccount.id,
    );
    const gmailClient = google.gmail({ version: 'v1', auth: oAuth2Client });

    for (const threadExternalId of threadExternalIds) {
      try {
        const thread = await this.paced(() =>
          gmailClient.users.threads.get({
            userId: 'me',
            id: threadExternalId,
            format: 'minimal',
          }),
        );

        result.scannedThreads++;

        const labelsOf = (externalId: string) =>
          (
            thread.data.messages?.find((message) => message.id === externalId)
              ?.labelIds ?? []
          ).join(',');

        // Trash, spam and chat are never imported, so they are not missing either
        const externalIdsInGmail = (thread.data.messages ?? [])
          .filter(
            (message) =>
              !(message.labelIds ?? []).some((labelId) =>
                MESSAGING_GMAIL_EXCLUDED_SYSTEM_LABELS.includes(labelId),
              ),
          )
          .map((message) => message.id)
          .filter(isDefined);

        if (externalIdsInGmail.length === 0) {
          continue;
        }

        const alreadyImported = await this.findImportedExternalIds({
          workspaceId,
          messageChannelId: messageChannel.id,
          externalIds: externalIdsInGmail,
        });

        const missingExternalIds = externalIdsInGmail.filter(
          (externalId) => !alreadyImported.has(externalId),
        );

        if (missingExternalIds.length === 0) {
          continue;
        }

        result.threadsWithMissingMessages++;
        result.missingMessages += missingExternalIds.length;

        if (dryRun) {
          continue;
        }

        // ALL_FOLDERS short-circuits the folder filter, which is the whole
        // point here: these messages are missing precisely because they do
        // not carry the synced label.
        const messages = await this.paced(() =>
          this.gmailGetMessagesService.getMessages(
            missingExternalIds,
            connectedAccount,
            {
              ...messageChannel,
              messageFolderImportPolicy: MessageFolderImportPolicy.ALL_FOLDERS,
            },
          ),
        );

        // Whatever Gmail would not hand over stays out of the CRM, so it is a failure, not a skip
        const returnedExternalIds = new Set(
          messages.map((message) => message.externalId),
        );
        const notReturned = missingExternalIds.filter(
          (externalId) => !returnedExternalIds.has(externalId),
        );

        if (notReturned.length > 0) {
          result.errors++;
          this.logger.warn(
            `Thread completion failed for ${threadExternalId}: nothing to import for ${notReturned
              .map((externalId) => `${externalId} [${labelsOf(externalId)}]`)
              .join(', ')}`,
          );
        }

        if (messages.length === 0) {
          continue;
        }

        // A message already in the CRM from the other mailbox must come before
        // the reply that follows it, or the reply starts a thread of its own.
        messages.sort(
          (a, b) =>
            (a.receivedAt?.getTime() ?? 0) - (b.receivedAt?.getTime() ?? 0),
        );

        await this.saveMessagesService.saveMessagesAndEnqueueContactCreation({
          messagesToSave: messages,
          messageChannel,
          connectedAccount,
          workspaceId,
          folderLinkUpdate: 'add',
        });

        result.importedMessages += messages.length;
      } catch (error) {
        result.errors++;
        this.logger.warn(
          `Thread completion failed for ${threadExternalId}: ${error.message}`,
        );
      }
    }

    return result;
  }

  // A reply sent from the other mailbox sits in a Gmail thread this channel has
  // never seen: thread ids are per mailbox. The RFC Message-ID is shared, so
  // the conversation can be looked up here by it.
  async discoverThreadExternalIds({
    workspaceId,
    messageChannel,
    connectedAccount,
    limit,
  }: {
    workspaceId: string;
    messageChannel: MessageChannelEntity;
    connectedAccount: ConnectedAccountEntity;
    limit: number;
  }): Promise<{ threadExternalIds: string[]; result: ThreadDiscoveryResult }> {
    const result: ThreadDiscoveryResult = { discoveredThreads: 0, errors: 0 };
    const threadExternalIds: string[] = [];

    const candidates = await this.findThreadsMissingFromChannel({
      workspaceId,
      messageChannelId: messageChannel.id,
      handles: [
        connectedAccount.handle,
        ...(connectedAccount.handleAliases ?? []),
      ],
      limit,
    });

    if (candidates.length === 0) {
      return { threadExternalIds, result };
    }

    const oAuth2Client = await this.googleOAuth2ClientProvider.getClient(
      connectedAccount.id,
    );
    const gmailClient = google.gmail({ version: 'v1', auth: oAuth2Client });

    for (const candidate of candidates) {
      try {
        for (const headerMessageId of candidate.headerMessageIds) {
          const response = await this.paced(() =>
            gmailClient.users.messages.list({
              userId: 'me',
              q: `rfc822msgid:${headerMessageId.replace(/^<|>$/g, '')}`,
              maxResults: 1,
            }),
          );
          const threadExternalId = response.data.messages?.[0]?.threadId;

          if (isDefined(threadExternalId)) {
            threadExternalIds.push(threadExternalId);
            result.discoveredThreads++;
            break;
          }
        }
      } catch (error) {
        result.errors++;
        this.logger.warn(
          `Thread discovery failed for ${candidate.messageThreadId}: ${error.message}`,
        );
      }
    }

    return { threadExternalIds: [...new Set(threadExternalIds)], result };
  }

  // A deal made from mail that never got the synced label has no emails at
  // all, so look up its contact's conversations in this mailbox directly.
  async discoverContactThreadExternalIds({
    workspaceId,
    messageChannel,
    connectedAccount,
    limit,
  }: {
    workspaceId: string;
    messageChannel: MessageChannelEntity;
    connectedAccount: ConnectedAccountEntity;
    limit: number;
  }): Promise<{ threadExternalIds: string[]; result: ThreadDiscoveryResult }> {
    const result: ThreadDiscoveryResult = { discoveredThreads: 0, errors: 0 };
    const threadExternalIds: string[] = [];

    const ownDomain = connectedAccount.handle.split('@')[1]?.toLowerCase();
    const contactHandles = (
      await this.findOpenDealContactHandles({ workspaceId, limit })
    ).filter((handle) => !handle.endsWith(`@${ownDomain}`));

    if (contactHandles.length === 0) {
      return { threadExternalIds, result };
    }

    const knownThreadExternalIds = await this.findChannelThreadExternalIds({
      workspaceId,
      messageChannelId: messageChannel.id,
    });

    const oAuth2Client = await this.googleOAuth2ClientProvider.getClient(
      connectedAccount.id,
    );
    const gmailClient = google.gmail({ version: 'v1', auth: oAuth2Client });

    for (const handle of contactHandles) {
      try {
        const response = await this.paced(() =>
          gmailClient.users.threads.list({
            userId: 'me',
            q: `{from:${handle} to:${handle} cc:${handle}} newer_than:${CONTACT_THREAD_LOOKBACK_DAYS}d`,
            maxResults: CONTACT_THREADS_PER_HANDLE,
          }),
        );

        for (const thread of response.data.threads ?? []) {
          if (
            isDefined(thread.id) &&
            !knownThreadExternalIds.has(thread.id)
          ) {
            threadExternalIds.push(thread.id);
            result.discoveredThreads++;
          }
        }
      } catch (error) {
        result.errors++;
        this.logger.warn(`Contact thread discovery failed: ${error.message}`);
      }
    }

    return { threadExternalIds: [...new Set(threadExternalIds)], result };
  }

  private async findOpenDealContactHandles({
    workspaceId,
    limit,
  }: {
    workspaceId: string;
    limit: number;
  }): Promise<string[]> {
    return this.workspaceOrmManager.executeInWorkspaceContext(async () => {
      const opportunityRepository =
        await this.workspaceOrmManager.getRepositoryWithoutPermissionChecks<OpportunityWorkspaceEntity>('opportunity');
      const personRepository =
        await this.workspaceOrmManager.getRepositoryWithoutPermissionChecks<PersonWorkspaceEntity>('person');

      const opportunities = await opportunityRepository.find({
        where: {
          stage: Not(In(CLOSED_OPPORTUNITY_STAGES)),
          pointOfContactId: Not(IsNull()),
        },
        select: { id: true, pointOfContactId: true },
        order: { updatedAt: 'DESC' },
        take: limit,
      });

      const personIds = [
        ...new Set(
          opportunities
            .map((opportunity) => opportunity.pointOfContactId)
            .filter(isDefined),
        ),
      ];

      if (personIds.length === 0) {
        return [];
      }

      const people = await personRepository.find({
        where: { id: In(personIds) },
      });

      return [
        ...new Set(
          people
            .flatMap((person) => [
              person.emails?.primaryEmail,
              ...(person.emails?.additionalEmails ?? []),
            ])
            .filter(isNonEmptyString)
            .map((handle) => handle.trim().toLowerCase()),
        ),
      ];
    }, buildSystemAuthContext(workspaceId));
  }

  private async findChannelThreadExternalIds({
    workspaceId,
    messageChannelId,
  }: {
    workspaceId: string;
    messageChannelId: string;
  }): Promise<Set<string>> {
    const associations =
      await this.workspaceOrmManager.executeInWorkspaceContext(
        async () => {
          const associationRepository =
            await this.workspaceOrmManager.getRepositoryWithoutPermissionChecks<MessageChannelMessageAssociationWorkspaceEntity>('messageChannelMessageAssociation');

          return associationRepository.find({
            where: { messageChannelId },
            select: { id: true, messageThreadExternalId: true },
          });
        },
        buildSystemAuthContext(workspaceId),
      );

    return new Set(
      associations
        .map((association) => association.messageThreadExternalId)
        .filter(isDefined),
    );
  }

  private async paced<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (!QUOTA_ERROR.test(error.message ?? '')) {
        throw error;
      }

      await sleep(QUOTA_RETRY_DELAY_MS);

      return call();
    } finally {
      await sleep(GMAIL_CALL_GAP_MS);
    }
  }

  // CRM threads the account took part in that this channel holds no copy of,
  // newest first, each with a few Message-IDs to look the thread up by.
  private async findThreadsMissingFromChannel({
    workspaceId,
    messageChannelId,
    handles,
    limit,
  }: {
    workspaceId: string;
    messageChannelId: string;
    handles: string[];
    limit: number;
  }): Promise<{ messageThreadId: string; headerMessageIds: string[] }[]> {
    return this.workspaceOrmManager.executeInWorkspaceContext(async () => {
      const participantRepository =
        await this.workspaceOrmManager.getRepositoryWithoutPermissionChecks<MessageParticipantWorkspaceEntity>('messageParticipant');
      const messageRepository =
        await this.workspaceOrmManager.getRepositoryWithoutPermissionChecks<MessageWorkspaceEntity>('message');
      const associationRepository =
        await this.workspaceOrmManager.getRepositoryWithoutPermissionChecks<MessageChannelMessageAssociationWorkspaceEntity>('messageChannelMessageAssociation');

      const participants = await participantRepository.find({
        where: handles.map((handle) => ({ handle: ILike(handle) })),
        select: { id: true, messageId: true },
      });
      const ownMessages = await this.findMessagesByIds(
        messageRepository,
        participants.map((participant) => participant.messageId),
      );

      const associations = await associationRepository.find({
        where: { messageChannelId },
        select: { id: true, messageId: true },
      });
      const coveredThreadIds = new Set(
        (
          await this.findMessagesByIds(
            messageRepository,
            associations.map((association) => association.messageId),
          )
        ).map((message) => message.messageThreadId),
      );

      const messagesByThreadId = new Map<string, MessageWorkspaceEntity[]>();

      for (const message of ownMessages) {
        if (
          !isDefined(message.messageThreadId) ||
          coveredThreadIds.has(message.messageThreadId)
        ) {
          continue;
        }

        const threadMessages =
          messagesByThreadId.get(message.messageThreadId) ?? [];

        threadMessages.push(message);
        messagesByThreadId.set(message.messageThreadId, threadMessages);
      }

      const receivedAt = (message: MessageWorkspaceEntity) =>
        new Date(message.receivedAt ?? 0).getTime();

      return [...messagesByThreadId.entries()]
        .map(([messageThreadId, threadMessages]) => ({
          messageThreadId,
          latestReceivedAt: Math.max(...threadMessages.map(receivedAt)),
          headerMessageIds: threadMessages
            .sort((a, b) => receivedAt(a) - receivedAt(b))
            .map((message) => message.headerMessageId)
            .filter(isDefined)
            .slice(0, DISCOVERY_MESSAGE_IDS_PER_THREAD),
        }))
        .filter((candidate) => candidate.headerMessageIds.length > 0)
        .sort((a, b) => b.latestReceivedAt - a.latestReceivedAt)
        .slice(0, limit)
        .map(({ messageThreadId, headerMessageIds }) => ({
          messageThreadId,
          headerMessageIds,
        }));
    }, buildSystemAuthContext(workspaceId));
  }

  private async findMessagesByIds(
    messageRepository: Awaited<
      ReturnType<WorkspaceOrmManager['getRepository']>
    >,
    messageIds: (string | null)[],
  ): Promise<MessageWorkspaceEntity[]> {
    const ids = [...new Set(messageIds.filter(isDefined))];
    const messages: MessageWorkspaceEntity[] = [];

    for (let index = 0; index < ids.length; index += FIND_CHUNK_SIZE) {
      messages.push(
        ...((await messageRepository.find({
          where: { id: In(ids.slice(index, index + FIND_CHUNK_SIZE)) },
          select: {
            id: true,
            messageThreadId: true,
            headerMessageId: true,
            receivedAt: true,
          },
        })) as MessageWorkspaceEntity[]),
      );
    }

    return messages;
  }

  private async findImportedExternalIds({
    workspaceId,
    messageChannelId,
    externalIds,
  }: {
    workspaceId: string;
    messageChannelId: string;
    externalIds: string[];
  }): Promise<Set<string>> {
    const associations =
      await this.workspaceOrmManager.executeInWorkspaceContext(
        async () => {
          const associationRepository =
            await this.workspaceOrmManager.getRepositoryWithoutPermissionChecks('messageChannelMessageAssociation');

          return associationRepository.find({
            where: {
              messageChannelId,
              messageExternalId: In(externalIds),
            },
            select: { id: true, messageExternalId: true },
          });
        },
        buildSystemAuthContext(workspaceId),
      );

    return new Set(
      associations
        .map((association) => association.messageExternalId)
        .filter(isDefined),
    );
  }
}
