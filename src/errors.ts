/** Why something was refused. The code is for your program; the message, for whoever reads the logs. */
export type TenancyErrorCode =
    /** Every connection was taken for too long. */
    | 'busy'
    | 'not_found'
    /** Another tenant has that slug. */
    | 'slug_taken'
    /** A slug names the database, so it can't change. */
    | 'slug_changed'
    | 'slug_invalid'
    | 'suspended'
    /** Its database is not up to date, or has a problem. */
    | 'not_ready'
    /** Only a suspended tenant can be removed. */
    | 'not_suspended'
    /** Its database is there: restoring over it would lose what it has. */
    | 'not_lost'
    /** It was removed before having anything to keep. */
    | 'no_backup'

export class TenancyError extends Error {
    constructor(
        readonly code: TenancyErrorCode,
        message: string,
    ) {
        super(message)
        this.name = 'TenancyError'
    }
}

export type ProblemCode =
    /** It was in use and is no longer there, or came back empty: restore a backup. */
    | 'lost'
    /** It belongs to another tenant: someone restored a backup in the wrong place. */
    | 'foreign'
    /** Something that is not ours was already there. It was left alone. */
    | 'occupied'
    /** It was prepared by a newer version of the program. */
    | 'too_new'
    /** PostgreSQL, or one of your steps, failed. */
    | 'failed'

/** What is wrong with a database. It is written down next to its tenant. */
export interface Problem {
    code: ProblemCode
    message: string
    /** What PostgreSQL or the network called it, like `42501` or `ECONNREFUSED`. */
    cause?: string
}

const MESSAGES = {
    lost: 'The database is gone or came back empty. Restore it from a backup.',
    foreign: 'The database belongs to another tenant. Nothing was touched.',
    occupied: 'There was already a database with that name, with other things in it. Nothing was touched.',
    too_new: 'The database is newer than this program. Update the program.',
}

export const problem = (code: keyof typeof MESSAGES): Problem => ({ code, message: MESSAGES[code] })

export class DatabaseProblem extends Error {
    readonly problem: Problem

    constructor(code: keyof typeof MESSAGES) {
        super(MESSAGES[code])
        this.name = 'DatabaseProblem'
        this.problem = problem(code)
    }
}

/** Turns whatever failed into something that can be written down and shown. */
export function problemOf(error: unknown): Problem {
    if (error instanceof DatabaseProblem) return error.problem
    const { code, message = String(error) } = Object(error) as { code?: string; message?: string }
    return { code: 'failed', message, ...(code && { cause: code }) }
}
