/**
 * Email templates. The set of messages, their links and their parameters follow Vaultwarden's
 * `src/mail.rs` (the wording is our own). Each template turns typed data into blocks; the
 * layout escapes and renders them.
 */
import { type EmailContent, PRODUCT_NAME, shortValue } from './layout';
import { vaultLink } from './links';

export type EmergencyAccessType = 'view' | 'takeover';

/**
 * Ids that go into web vault links (`userId`, `orgId`, `memberId`, `emergencyAccessId`) must be
 * GUIDs: the web vault checks them with `isId()` and rejects the link otherwise.
 */
export interface TemplateData {
  /** Registration: link to finish creating the account (`/identity/accounts/register/*`). */
  registerVerifyEmail: { email: string; token: string };
  /** Sent after an account is created. */
  welcome: Record<string, never>;
  /** Verify the address of an existing account (`/api/accounts/verify-email`). */
  verifyEmail: { userId: string; token: string };
  /** A login from a device the account hasn't used before. */
  newDeviceLogin: { deviceName: string; deviceType: string; ipAddress: string; date: Date };
  /** `/api/accounts/password-hint`; `hint` is null when the account has none. */
  passwordHint: { hint: string | null };
  /** Two-step login code sent by email. */
  twoFactorEmail: { token: string };
  /** Code that confirms a change of the account's email address. */
  changeEmail: { token: string };
  /** `/api/accounts/delete-recover`: link that deletes the account. */
  deleteAccount: { userId: string; email: string; token: string };
  /** Invitation to join an organization. */
  orgInvite: {
    email: string;
    orgName: string;
    orgId: string;
    memberId: string;
    token: string;
    /** Whether the invited address already has an account (has keys) on this server. */
    hasExistingAccount: boolean;
  };
  /** To organization admins: an invited member accepted. */
  orgInviteAccepted: { orgName: string; memberEmail: string };
  /** To the member: an admin confirmed their membership. */
  orgInviteConfirmed: { orgName: string };
  /** Invitation to become someone's emergency contact. */
  emergencyAccessInvite: {
    emergencyAccessId: string;
    grantorName: string;
    email: string;
    token: string;
  };
  /** To the grantor: the contact accepted. */
  emergencyAccessInviteAccepted: { granteeEmail: string };
  /** To the contact: the grantor confirmed them. */
  emergencyAccessInviteConfirmed: { grantorName: string };
  /** To the grantor: a contact asked for access. */
  emergencyAccessRecoveryInitiated: {
    granteeName: string;
    accessType: EmergencyAccessType;
    waitDays: number;
  };
  /** To the grantor: reminder that a pending request will be granted. */
  emergencyAccessRecoveryReminder: {
    granteeName: string;
    accessType: EmergencyAccessType;
    daysLeft: number;
  };
  /** To the grantor: a request was granted because the wait ran out. */
  emergencyAccessRecoveryTimedOut: { granteeName: string; accessType: EmergencyAccessType };
  /** To the contact: the grantor approved the request. */
  emergencyAccessRecoveryApproved: { grantorName: string };
  /** To the contact: the grantor rejected the request. */
  emergencyAccessRecoveryRejected: { grantorName: string };
  /** Code for user verification without a master password (`/api/accounts/request-otp`). */
  protectedActionCode: { token: string };
  /** Security notice: two-step login was turned off with the recovery code. */
  twoFactorRecovered: { ipAddress: string; date: Date };
  /** The member was removed from an organization because they don't meet one of its policies. */
  removedFromOrgByPolicy: { orgName: string; policy: 'twoFactor' | 'singleOrg' };
  /** Operator test message (`scripts/send-test-email.ts`). */
  test: Record<string, never>;
}

export type TemplateName = keyof TemplateData;

type Template<K extends TemplateName> = (
  data: TemplateData[K],
  vaultUrl: string | undefined,
) => EmailContent;

const p = (text: string) => ({ kind: 'paragraph' as const, text });
/** User-supplied values (names, emails) are reduced to one short line before use in a sentence. */
const v = shortValue;

const accessLabel = (type: EmergencyAccessType) => (type === 'view' ? 'view' : 'take over');

/** "Tuesday, December 22, 2026 at 12:41 AM UTC" */
export function formatDate(date: Date): string {
  return `${new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(date)} UTC`;
}

const IGNORE = 'If you did not request this, you can safely ignore this email.';

export const templates: { [K in TemplateName]: Template<K> } = {
  registerVerifyEmail: ({ email, token }, vaultUrl) => ({
    subject: 'Verify your email',
    blocks: [
      p(`Verify this email address to finish creating your ${PRODUCT_NAME} account.`),
      {
        kind: 'button',
        label: 'Verify email address',
        // Vaultwarden: send_register_verify_email
        url: vaultLink(vaultUrl, 'finish-signup/', { email, token, fromEmail: 'true' }),
      },
      p('If you did not try to create an account, you can safely ignore this email.'),
    ],
  }),

  welcome: (_data, vaultUrl) => ({
    subject: `Welcome to ${PRODUCT_NAME}`,
    blocks: [
      p('Your account has been created. You can now log in from the web vault and the apps.'),
      ...(vaultUrl
        ? [{ kind: 'button' as const, label: 'Open the web vault', url: `${vaultUrl}/` }]
        : []),
    ],
  }),

  verifyEmail: ({ userId, token }, vaultUrl) => ({
    subject: 'Verify your email',
    blocks: [
      p('Verify the email address of your account with the link below.'),
      {
        kind: 'button',
        label: 'Verify email address',
        // Vaultwarden: templates/email/verify_email.hbs
        url: vaultLink(vaultUrl, 'verify-email/', { userId, token }),
      },
      p(IGNORE),
    ],
  }),

  newDeviceLogin: ({ deviceName, deviceType, ipAddress, date }) => ({
    subject: 'New device logged in',
    blocks: [
      p('Your account was just used to log in from a new device.'),
      {
        kind: 'details',
        rows: [
          ['Date', formatDate(date)],
          ['Device', deviceName],
          ['Device type', deviceType],
          ['IP address', ipAddress],
        ],
      },
      p(
        'If this was you, there is nothing to do. If not, change your master password ' +
          'right away and log out of all sessions from the account settings.',
      ),
    ],
  }),

  passwordHint: ({ hint }) => ({
    subject: 'Your master password hint',
    blocks:
      hint === null || hint.trim() === ''
        ? [p('You asked for your master password hint, but your account has no hint set.')]
        : [
            p('You asked for your master password hint. It is:'),
            { kind: 'details', rows: [['Hint', hint]] },
            p('If you did not ask for your hint, you can safely ignore this email.'),
          ],
  }),

  twoFactorEmail: ({ token }) => ({
    subject: 'Your two-step login code',
    blocks: [
      p('Enter this code to finish logging in:'),
      { kind: 'code', value: token },
      p('If you are not trying to log in, change your master password, because someone knows it.'),
    ],
  }),

  changeEmail: ({ token }) => ({
    subject: 'Confirm your new email address',
    blocks: [
      p('Enter this code to confirm the change of your account email address:'),
      { kind: 'code', value: token },
      p('If you did not ask to change your email address, you can safely ignore this email.'),
    ],
  }),

  deleteAccount: ({ userId, email, token }, vaultUrl) => ({
    subject: 'Delete your account',
    blocks: [
      p(
        'Use the link below to delete your account. Deleting it permanently removes your vault ' +
          'and cannot be undone.',
      ),
      {
        kind: 'button',
        label: 'Delete my account',
        // Vaultwarden: templates/email/delete_account.hbs
        url: vaultLink(vaultUrl, 'verify-recover-delete', { userId, token, email }),
      },
      p('If you did not ask to delete your account, you can safely ignore this email.'),
    ],
  }),

  orgInvite: ({ email, orgName, orgId, memberId, token, hasExistingAccount }, vaultUrl) => ({
    subject: `Join ${v(orgName)}`,
    blocks: [
      p(`You have been invited to join the organization ${v(orgName)}.`),
      {
        kind: 'button',
        label: 'Accept invitation',
        // Vaultwarden: send_invite. The web vault refuses the link unless both
        // initOrganization and orgUserHasExistingUser are present.
        url: vaultLink(vaultUrl, 'accept-organization/', {
          email,
          // Display-only parameters get the same short, single-line value as the body.
          organizationName: v(orgName),
          organizationId: orgId,
          organizationUserId: memberId,
          token,
          initOrganization: 'false',
          orgUserHasExistingUser: hasExistingAccount ? 'true' : 'false',
        }),
      },
      p('If you were not expecting this invitation, you can ignore this email.'),
    ],
  }),

  orgInviteAccepted: ({ orgName, memberEmail }) => ({
    subject: 'Invitation accepted',
    blocks: [
      p(`${v(memberEmail)} accepted your invitation to join ${v(orgName)}.`),
      p('Confirm the new member from the organization’s Members page to give them access.'),
    ],
  }),

  orgInviteConfirmed: ({ orgName }) => ({
    subject: `You've been confirmed in ${v(orgName)}`,
    blocks: [p(`You are now a confirmed member of ${v(orgName)} and can use its shared items.`)],
  }),

  emergencyAccessInvite: ({ emergencyAccessId, grantorName, email, token }, vaultUrl) => ({
    subject: 'Emergency access invitation',
    blocks: [
      p(`${v(grantorName)} invited you to be an emergency contact.`),
      {
        kind: 'button',
        label: 'Accept invitation',
        // Vaultwarden: send_emergency_access_invite
        url: vaultLink(vaultUrl, 'accept-emergency/', {
          id: emergencyAccessId,
          name: v(grantorName),
          email,
          token,
        }),
      },
      p('If you were not expecting this invitation, you can ignore this email.'),
    ],
  }),

  emergencyAccessInviteAccepted: ({ granteeEmail }) => ({
    subject: 'Emergency contact accepted',
    blocks: [
      p(`${v(granteeEmail)} accepted your invitation to be an emergency contact.`),
      p('Confirm them under Settings › Emergency access to complete the setup.'),
    ],
  }),

  emergencyAccessInviteConfirmed: ({ grantorName }) => ({
    subject: 'Emergency contact confirmed',
    blocks: [p(`${v(grantorName)} confirmed you as an emergency contact.`)],
  }),

  emergencyAccessRecoveryInitiated: ({ granteeName, accessType, waitDays }) => ({
    subject: 'Emergency access requested',
    blocks: [
      p(`${v(granteeName)} asked to ${accessLabel(accessType)} your account.`),
      p(
        `Unless you approve or reject the request under Settings › Emergency access, it will be ` +
          `granted automatically in ${waitDays} day${waitDays === 1 ? '' : 's'}.`,
      ),
    ],
  }),

  emergencyAccessRecoveryReminder: ({ granteeName, accessType, daysLeft }) => ({
    subject: 'Pending emergency access request',
    blocks: [
      p(`${v(granteeName)} has a pending request to ${accessLabel(accessType)} your account.`),
      p(
        `Unless you approve or reject it under Settings › Emergency access, it will be granted ` +
          `automatically in ${daysLeft} day${daysLeft === 1 ? '' : 's'}.`,
      ),
    ],
  }),

  emergencyAccessRecoveryTimedOut: ({ granteeName, accessType }) => ({
    subject: 'Emergency access granted',
    blocks: [
      p(
        `The waiting period has passed, so ${v(granteeName)} can now ${accessLabel(accessType)} ` +
          'your account.',
      ),
      p(
        'If you did not expect this, change your master password and revoke the emergency contact.',
      ),
    ],
  }),

  emergencyAccessRecoveryApproved: ({ grantorName }) => ({
    subject: 'Emergency access approved',
    blocks: [p(`${v(grantorName)} approved your emergency access request.`)],
  }),

  emergencyAccessRecoveryRejected: ({ grantorName }) => ({
    subject: 'Emergency access rejected',
    blocks: [p(`${v(grantorName)} rejected your emergency access request.`)],
  }),

  protectedActionCode: ({ token }) => ({
    subject: 'Your verification code',
    blocks: [
      p('Enter this code to confirm the action you started:'),
      { kind: 'code', value: token },
      p('If you did not start anything, you can ignore this email. Do not share the code.'),
    ],
  }),

  twoFactorRecovered: ({ ipAddress, date }) => ({
    subject: 'Two-step login turned off',
    blocks: [
      p('Your recovery code was used to log in, which turned off two-step login for your account.'),
      {
        kind: 'details',
        rows: [
          ['Date', formatDate(date)],
          ['IP address', ipAddress],
        ],
      },
      p(
        'If this was you, set up two-step login again and save your new recovery code. If not, ' +
          'change your master password right away.',
      ),
    ],
  }),

  removedFromOrgByPolicy: ({ orgName, policy }) => ({
    subject: `Removed from ${v(orgName)}`,
    blocks: [
      p(
        policy === 'twoFactor'
          ? `You were removed from ${v(orgName)} because it requires two-step login and your ` +
              'account does not have it turned on. Turn it on, then ask an administrator to ' +
              'invite you again.'
          : `You were removed from ${v(orgName)} because its policy does not allow members to ` +
              'belong to other organizations. Leave the others, then ask an administrator to ' +
              'invite you again.',
      ),
    ],
  }),

  test: () => ({
    subject: `${PRODUCT_NAME} test email`,
    blocks: [p(`This is a test email from ${PRODUCT_NAME}. If you can read it, email works.`)],
  }),
};
