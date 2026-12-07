import { StandardObjectNameSingular } from 'twenty-shared/types';
import { useQuery } from '@apollo/client/react';
import { css } from '@linaria/core';
import { styled } from '@linaria/react';
import { isNonEmptyString } from '@sniptt/guards';
import { isDefined } from 'twenty-shared/utils';
import { IconPaperclip } from 'twenty-ui/icon';
import { LightButton } from 'twenty-ui/components/input';
import { Input } from 'twenty-ui/primitives/input';
import { themeCssVariables, useTheme } from 'twenty-ui/theme';

import { currentWorkspaceMemberState } from '@/auth/states/currentWorkspaceMemberState';
import { useFindOneRecord } from '@/object-record/hooks/useFindOneRecord';
import { useAtomStateValue } from '@/ui/utilities/state/jotai/hooks/useAtomStateValue';
import { ComposerFieldRow } from '@/activities/components/ComposerFieldRow';
import { ComposerHeader } from '@/activities/components/ComposerHeader';
import { EmailAttachmentsField } from '@/activities/emails/components/EmailAttachmentsField';
import { INLINE_EMAIL_BODY_EDITOR_PROFILE } from '@/activities/emails/editor/constants/InlineEmailBodyEditorProfile';
import { useUploadEmailImage } from '@/activities/emails/hooks/useUploadEmailImage';
import { EmailRecipientsFields } from '@/activities/emails/recipients/components/EmailRecipientsFields';
import { type EmailComposerContextRecord } from '@/activities/emails/recipients/types/EmailComposerContextRecord';
import { type AppReplyTarget } from '@/activities/emails/types/AppReplyTarget';
import { type EmailComposerState } from '@/activities/emails/types/EmailComposerState';
import { getEmailComposerSenderPicker } from '@/activities/emails/utils/getEmailComposerSenderPicker';
import { type ConnectedAccount } from '@/accounts/types/ConnectedAccount';
import { filterConnectedAccountsAbleToSendEmail } from '@/accounts/utils/filterConnectedAccountsAbleToSendEmail';
import { FormAdvancedTextFieldInput } from '@/advanced-text-editor/components/FormAdvancedTextFieldInput';
import { Select } from '@/ui/input/components/Select';
import { GET_MY_CONNECTED_ACCOUNTS } from '@/settings/accounts/graphql/queries/getMyConnectedAccounts';
import { useLingui } from '@lingui/react/macro';

const StyledFieldsContainer = styled.div`
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  width: 100%;
`;

const StyledBody = styled.div`
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  padding: ${themeCssVariables.spacing[2]} ${themeCssVariables.spacing[3]};
`;

const StyledAttachments = styled.div`
  display: flex;
  flex-direction: column;
  gap: ${themeCssVariables.spacing[2]};
  padding: 0 ${themeCssVariables.spacing[3]} ${themeCssVariables.spacing[2]};
`;

const ATTACH_ACTION_CLASS_NAME = css`
  align-self: flex-start;
`;

const StyledRecipientLimitWarning = styled.div`
  color: ${themeCssVariables.color.red};
  font-size: ${themeCssVariables.font.size.xs};
  padding: ${themeCssVariables.spacing[1]} ${themeCssVariables.spacing[3]};
`;

const StyledSignatureLabel = styled.div`
  color: ${themeCssVariables.font.color.tertiary};
  font-size: ${themeCssVariables.font.size.xs};
  padding: 0 ${themeCssVariables.spacing[1]};
`;

const StyledSignaturePreview = styled.iframe`
  background: transparent;
  border: none;
  height: 80px;
  width: 100%;
`;

// Force signature text white in the compose preview when Twenty is in dark
// mode; the signature HTML keeps its dark color in the actual email.
const buildSignaturePreviewDocument = (
  html: string,
  isDark: boolean,
): string => {
  const baseStyle = `<style>html,body{margin:0;background:transparent;}${
    isDark ? 'body,body *{color:#ffffff !important;}' : ''
  }</style>`;

  return `${baseStyle}${html}`;
};

type EmailComposerFieldsProps = {
  composerState: EmailComposerState;
  contextRecord?: EmailComposerContextRecord | null;
  // For surfaces without a composer footer of their own.
  onAttachFiles?: () => void;
  appSender?: Pick<AppReplyTarget, 'connectedAccountId' | 'handle'> | null;
  shouldAutoFocusBody?: boolean;
};

export const EmailComposerFields = ({
  composerState,
  contextRecord,
  onAttachFiles,
  appSender,
  shouldAutoFocusBody = false,
}: EmailComposerFieldsProps) => {
  const { t } = useLingui();
  const theme = useTheme();
  const { uploadEmailImage } = useUploadEmailImage();

  // The signature itself is appended server side; this only shows the sender
  // what will be added.
  const currentWorkspaceMember = useAtomStateValue(currentWorkspaceMemberState);
  const { record: workspaceMemberRecord } = useFindOneRecord({
    objectNameSingular: StandardObjectNameSingular.WorkspaceMember,
    objectRecordId: currentWorkspaceMember?.id ?? '',
    skip: !isDefined(currentWorkspaceMember?.id),
  });
  const signatureHtml =
    (workspaceMemberRecord as { emailSignature?: string | null } | undefined)
      ?.emailSignature ?? '';
  const { data: accountsData } = useQuery<{
    myConnectedAccounts: Pick<
      ConnectedAccount,
      | 'id'
      | 'handle'
      | 'handleAliases'
      | 'provider'
      | 'connectionParameters'
      | 'archivedAt'
    >[];
  }>(GET_MY_CONNECTED_ACCOUNTS);

  const sendableAccounts = filterConnectedAccountsAbleToSendEmail(
    accountsData?.myConnectedAccounts ?? [],
  );

  const {
    options: senderOptions,
    selectedValue: selectedSenderValue,
    getSenderForValue,
  } = getEmailComposerSenderPicker({
    sendableAccounts,
    appSender,
    sender: composerState,
  });

  const hasMultipleSenders = senderOptions.length > 1;

  const handleSenderChange = (value: string) => {
    const nextSender = getSenderForValue(value);

    if (isDefined(nextSender)) {
      composerState.setSender(nextSender);
    }
  };

  return (
    <StyledFieldsContainer>
      <ComposerHeader>
        {hasMultipleSenders && (
          <ComposerFieldRow label={t`From`}>
            <Select
              dropdownId="email-composer-from-account"
              fullWidth
              variant="transparent"
              value={selectedSenderValue}
              options={senderOptions}
              onChange={handleSenderChange}
            />
          </ComposerFieldRow>
        )}
        <EmailRecipientsFields
          recipientsByFieldId={composerState.recipientsByFieldId}
          onChange={composerState.setRecipientsByFieldId}
          onSubmit={composerState.handleSend}
          contextRecord={contextRecord}
        />
        <ComposerFieldRow label={t`Subject`} hasDivider={false}>
          <Input
            variant="plain"
            hasFocusRing={false}
            type="text"
            aria-label={t`Subject`}
            value={composerState.subject}
            onChange={(event) => composerState.setSubject(event.target.value)}
          />
        </ComposerFieldRow>
      </ComposerHeader>
      {composerState.exceedsRecipientLimit && (
        <StyledRecipientLimitWarning>
          {t`Too many recipients (${composerState.recipientCount}/${composerState.maxRecipients}).`}
        </StyledRecipientLimitWarning>
      )}
      <StyledBody>
        <FormAdvancedTextFieldInput
          value={composerState.body}
          onChange={composerState.setBody}
          profile={INLINE_EMAIL_BODY_EDITOR_PROFILE}
          onImageUpload={uploadEmailImage}
          autoFocus={shouldAutoFocusBody}
        />
      </StyledBody>
      {isNonEmptyString(signatureHtml) && (
        <>
          <StyledSignatureLabel>
            {t`Signature (added automatically)`}
          </StyledSignatureLabel>
          <StyledSignaturePreview
            title="email-signature-preview"
            srcDoc={buildSignaturePreviewDocument(
              signatureHtml,
              theme.name === 'dark',
            )}
          />
        </>
      )}
      {(composerState.files.length > 0 || isDefined(onAttachFiles)) && (
        <StyledAttachments>
          {isDefined(onAttachFiles) && (
            <LightButton
              className={ATTACH_ACTION_CLASS_NAME}
              emphasis="subtle"
              size="sm"
              startIcon={<IconPaperclip />}
              onClick={onAttachFiles}
            >
              {t`Attach files`}
            </LightButton>
          )}
          {composerState.files.length > 0 && (
            <EmailAttachmentsField
              files={composerState.files}
              onChange={composerState.setFiles}
            />
          )}
        </StyledAttachments>
      )}
    </StyledFieldsContainer>
  );
};
