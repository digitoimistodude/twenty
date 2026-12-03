import { google } from 'googleapis';

import { type ConnectedAccountEntity } from 'src/engine/metadata-modules/connected-account/entities/connected-account.entity';
import { type MessageChannelEntity } from 'src/engine/metadata-modules/message-channel/entities/message-channel.entity';
import { type WorkspaceOrmManager } from 'src/engine/twenty-orm/workspace-orm.manager';
import { type GoogleOAuth2ClientProvider } from 'src/modules/connected-account/oauth2-client-manager/drivers/google/google-oauth2-client.provider';
import { type GmailGetMessagesService } from 'src/modules/messaging/message-import-manager/drivers/gmail/services/gmail-get-messages.service';
import { type MessagingSaveMessagesAndEnqueueContactCreationService } from 'src/modules/messaging/message-import-manager/services/messaging-save-messages-and-enqueue-contact-creation.service';
import { MessagingThreadCompletionService } from 'src/modules/messaging/message-import-manager/services/messaging-thread-completion.service';

jest.mock('googleapis', () => ({ google: { gmail: jest.fn() } }));

type GmailThreadMessage = { id: string; labelIds: string[] };

const completeThread = async ({
  threadMessages,
  returnedExternalIds,
}: {
  threadMessages: GmailThreadMessage[];
  returnedExternalIds: string[];
}) => {
  (google.gmail as jest.Mock).mockReturnValue({
    users: {
      threads: {
        get: async () => ({ data: { messages: threadMessages } }),
      },
    },
  });

  const workspaceOrmManager = {
    executeInWorkspaceContext: async (callback: () => Promise<unknown>) =>
      callback(),
    getRepositoryWithoutPermissionChecks: () => ({
      find: async () => [
        { id: 'association-1', messageExternalId: 'imported' },
      ],
    }),
  } as unknown as WorkspaceOrmManager;

  const gmailGetMessagesService = {
    getMessages: async () =>
      returnedExternalIds.map((externalId) => ({
        externalId,
        receivedAt: new Date(),
      })),
  } as unknown as GmailGetMessagesService;

  const saveMessagesService = {
    saveMessagesAndEnqueueContactCreation: jest.fn(),
  } as unknown as MessagingSaveMessagesAndEnqueueContactCreationService;

  const service = new MessagingThreadCompletionService(
    { getClient: async () => ({}) } as unknown as GoogleOAuth2ClientProvider,
    workspaceOrmManager,
    gmailGetMessagesService,
    saveMessagesService,
  );

  return service.completeThreads({
    workspaceId: 'workspace-1',
    messageChannel: { id: 'channel-1' } as MessageChannelEntity,
    connectedAccount: { id: 'account-1' } as ConnectedAccountEntity,
    threadExternalIds: ['thread-1'],
    dryRun: false,
  });
};

describe('MessagingThreadCompletionService.completeThreads', () => {
  // The service paces its Gmail calls with real delays
  beforeEach(() => {
    jest.useRealTimers();
  });

  it('does not count trashed messages as missing', async () => {
    const result = await completeThread({
      threadMessages: [
        { id: 'imported', labelIds: ['INBOX'] },
        { id: 'deleted-draft', labelIds: ['DRAFT', 'TRASH'] },
      ],
      returnedExternalIds: [],
    });

    expect(result.missingMessages).toBe(0);
    expect(result.errors).toBe(0);
  });

  it('counts a missing message Gmail does not return as an error', async () => {
    const result = await completeThread({
      threadMessages: [
        { id: 'imported', labelIds: ['INBOX'] },
        { id: 'reply', labelIds: ['SENT'] },
      ],
      returnedExternalIds: [],
    });

    expect(result.missingMessages).toBe(1);
    expect(result.importedMessages).toBe(0);
    expect(result.errors).toBe(1);
  });

  it('imports a missing message Gmail returns', async () => {
    const result = await completeThread({
      threadMessages: [
        { id: 'imported', labelIds: ['INBOX'] },
        { id: 'reply', labelIds: ['SENT'] },
      ],
      returnedExternalIds: ['reply'],
    });

    expect(result.importedMessages).toBe(1);
    expect(result.errors).toBe(0);
  });
});
