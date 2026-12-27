/**
 * How many times a learner may sit a final exam.
 *
 * Alone in its file because the server enforces it (`lib/learn/assessment.ts`,
 * server only) and the exam page announces it before the first try: that page
 * used to promise « autant de fois que nécessaire ».
 */
export const FINAL_EXAM_MAX_ATTEMPTS = 3
