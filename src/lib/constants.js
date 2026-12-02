'use strict';
/**
 * Cross-module timing/window constants.
 *
 * These values used to be duplicated in background/, services/ and src/ with
 * "must match" comments. They now live here once. Modules outside this file
 * import them instead of redefining the number.
 *
 * Deliberately NOT moved: values owned by preserved modules (storage backends,
 * encrypted cache, autofill engine, MCP bridge). Those modules stay frozen in
 * this refactor.
 */

export const SECOND_MS = 1000;
export const MINUTE_MS = 60 * SECOND_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/* login-capture queue: candidate waits briefly, queued items live half an hour */
export const CAPTURE_CANDIDATE_TTL_MS = 5 * MINUTE_MS;
export const CAPTURE_QUEUE_TTL_MS = 30 * MINUTE_MS;
/* a fresh page may only confirm a submit this recent (login redirect window) */
export const CAPTURE_PAGE_READY_TTL_MS = 90 * SECOND_MS;
/* a closing login popup has this long to redirect its opener tab */
export const CAPTURE_POPUP_OPENER_TTL_MS = 5 * SECOND_MS;
/*
 * Two-step logins (Google, Microsoft) submit the account name on one page and
 * the password on the next. The account is remembered this long so the password
 * step can be filed under it instead of as an entry with no username.
 */
export const CAPTURE_USERNAME_TTL_MS = 10 * MINUTE_MS;

/* popup edit draft + the background's copy of the same TTL (was duplicated) */
export const RESUME_TTL_MS = 30 * MINUTE_MS;

/* deferred fill record, OTP copy dedupe, default toast lifetime */
export const PENDING_FILL_TTL_MS = 90 * SECOND_MS;
export const OTP_COPY_DEDUPE_MS = 30 * SECOND_MS;
export const NOTIFICATION_DEFAULT_TTL_MS = 60 * SECOND_MS;

/* first badge paint after a service-worker wake-up */
export const BADGE_INITIAL_PAINT_DELAY_MS = 200;

/* recycle-bin purge default and the inline-unlock refresh throttle */
export const RECYCLE_BIN_PURGE_DEFAULT_DAYS = 90;
export const AUTOFILL_REFRESH_THROTTLE_MS = 30 * SECOND_MS;
