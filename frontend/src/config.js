// Credit limits are off unless REACT_APP_CREDITS_ENFORCED=true (mirrors the backend's CREDITS_ENFORCED)
export const CREDITS_ENFORCED = process.env.REACT_APP_CREDITS_ENFORCED === 'true';
