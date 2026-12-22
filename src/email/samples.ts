import type { TemplateData } from './templates';

/** Sample data for every template, used by the tests and `scripts/send-test-email.ts`. */
export const sampleData: TemplateData = {
  registerVerifyEmail: { email: 'new.user+tag@example.com', token: 'sample-register-token' },
  welcome: {},
  verifyEmail: { userId: '1f6a3c52-7d4e-4b8a-9c1d-2e3f4a5b6c7d', token: 'sample-verify-token' },
  newDeviceLogin: {
    deviceName: 'Firefox',
    deviceType: 'Firefox Extension',
    ipAddress: '192.0.2.10',
    date: new Date('2026-12-22T00:41:00Z'),
  },
  passwordHint: { hint: 'the usual, plus the year' },
  twoFactorEmail: { token: '123456' },
  changeEmail: { token: '654321' },
  deleteAccount: {
    userId: '1f6a3c52-7d4e-4b8a-9c1d-2e3f4a5b6c7d',
    email: 'user@example.com',
    token: 'sample-delete-token',
  },
  orgInvite: {
    email: 'invitee@example.com',
    orgName: 'Family & Friends',
    orgId: '5b0d1e2f-3a4b-4c5d-8e9f-0a1b2c3d4e5f',
    memberId: '9e8d7c6b-5a4f-4e3d-9c2b-1a0f9e8d7c6b',
    token: 'sample-invite-token',
    hasExistingAccount: false,
  },
  orgInviteAccepted: { orgName: 'Family & Friends', memberEmail: 'invitee@example.com' },
  orgInviteConfirmed: { orgName: 'Family & Friends' },
  emergencyAccessInvite: {
    emergencyAccessId: '2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f',
    grantorName: 'Alex Example',
    email: 'contact@example.com',
    token: 'sample-emergency-token',
  },
  emergencyAccessInviteAccepted: { granteeEmail: 'contact@example.com' },
  emergencyAccessInviteConfirmed: { grantorName: 'Alex Example' },
  emergencyAccessRecoveryInitiated: { granteeName: 'Sam Example', accessType: 'view', waitDays: 7 },
  emergencyAccessRecoveryReminder: {
    granteeName: 'Sam Example',
    accessType: 'takeover',
    daysLeft: 1,
  },
  emergencyAccessRecoveryTimedOut: { granteeName: 'Sam Example', accessType: 'takeover' },
  emergencyAccessRecoveryApproved: { grantorName: 'Alex Example' },
  emergencyAccessRecoveryRejected: { grantorName: 'Alex Example' },
  protectedActionCode: { token: '271828' },
  twoFactorRecovered: { ipAddress: '192.0.2.20', date: new Date('2026-12-22T00:41:00Z') },
  removedFromOrgByPolicy: { orgName: 'Family & Friends', policy: 'twoFactor' },
  test: {},
};
