// A grant application in the demo service. All records are synthetic (see README).

export const STATUSES = ["submitted", "in-review", "approved", "rejected"] as const;
export type Status = (typeof STATUSES)[number];

export interface Application {
  /** Service reference, e.g. CG-2026-0001. */
  reference: string;
  organisation: string;
  projectTitle: string;
  /** Whole pounds. */
  amountRequested: number;
  status: Status;
  /** ISO date (YYYY-MM-DD). */
  submittedOn: string;
  /** Always on a reserved domain (example.com). */
  contactEmail: string;
  /** Always in Ofcom's drama range (07700 900000 to 900999). */
  contactPhone: string;
}
