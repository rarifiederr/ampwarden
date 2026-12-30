// Transactional email through SES (#12). Handlers build a Mailer once per Lambda with
// mailerFromEnv() and call send(); see docs/email.md.
export * from './address';
export * from './layout';
export * from './links';
export * from './mailer';
export * from './templates';
