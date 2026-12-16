'use client'
import { useState } from 'react'
import CheckoutButton, { type ResumeNotice } from '@/components/payment/CheckoutButton'
import CheckoutConsents from '@/components/payment/CheckoutConsents'
import type { CheckoutConsent } from '@/lib/legal/checkout-consent'

/**
 * Paying for one course — XP-LAUNCH-FINAL-11.
 *
 * The three boxes of CGV art. 4 come first; the payment button stays locked
 * until all three are ticked. The boxes live here, not in the payment button,
 * which renders no input at all (it collects no payment data; safeguard 7).
 */
export default function CourseCheckoutPanel({
  courseId,
  resume = null,
  methods = [],
}: {
  courseId: string
  resume?: ResumeNotice | null
  /** Labels of the payment methods confirmed for the merchant account. */
  methods?: readonly string[]
}) {
  const [consent, setConsent] = useState<CheckoutConsent | null>(null)
  return (
    <div className="flex flex-col gap-5">
      <CheckoutConsents scope="course" onChange={setConsent} />
      <CheckoutButton courseId={courseId} consent={consent} blocked={consent === null} resume={resume} methods={methods} />
    </div>
  )
}
