// The package's error type. Same shape as minions' MinionsError (code, message, hint, details) and the same codes, so
// the minions CLI maps a ChannelError like its own (src/core/errors.ts treats one as a MinionsError).
export type ChannelErrorCode = 'AUTH_REQUIRED' | 'CONFLICT' | 'INVALID_CONFIG' | 'NETWORK_RETRYABLE' | 'NOT_FOUND' | 'PRECONDITION' | 'INTERNAL';

export class ChannelError extends Error {
  constructor(public code: ChannelErrorCode, message: string, public hint?: string, public details?: unknown) {
    super(message);
    this.name = 'ChannelError';
  }
}

export const isChannelError = (e: unknown): e is ChannelError => e instanceof ChannelError;
