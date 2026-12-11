// Read-only data access over the synthetic fixtures. Stands in for a real data store.
import fixtures from "../../fixtures/synthetic/applications.json" with { type: "json" };
import { STATUSES, type Application, type Status } from "./types.ts";

function isStatus(value: unknown): value is Status {
  return typeof value === "string" && (STATUSES as readonly string[]).includes(value);
}

export function parseApplications(data: unknown): Application[] {
  if (!Array.isArray(data)) throw new Error("Fixture must be an array");
  return data.map((row: Record<string, unknown>, i) => {
    const { reference, organisation, projectTitle, amountRequested, status, submittedOn, contactEmail, contactPhone } = row;
    if (
      typeof reference !== "string" ||
      typeof organisation !== "string" ||
      typeof projectTitle !== "string" ||
      typeof amountRequested !== "number" ||
      !isStatus(status) ||
      typeof submittedOn !== "string" ||
      typeof contactEmail !== "string" ||
      typeof contactPhone !== "string"
    ) {
      throw new Error(`Invalid application at index ${i}`);
    }
    return { reference, organisation, projectTitle, amountRequested, status, submittedOn, contactEmail, contactPhone };
  });
}

const applications = parseApplications(fixtures);

export function listApplications(): Application[] {
  return applications;
}

export function getApplication(reference: string): Application | undefined {
  return applications.find((a) => a.reference === reference);
}

export const STATUS_LABELS: Record<Status, string> = {
  submitted: "Submitted",
  "in-review": "In review",
  approved: "Approved",
  rejected: "Rejected",
};

const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
export function formatAmount(amount: number): string {
  return pounds.format(amount);
}

export function formatDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}
