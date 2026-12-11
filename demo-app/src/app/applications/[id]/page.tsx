import Link from "next/link";
import { notFound } from "next/navigation";
import {
  STATUS_LABELS,
  formatAmount,
  formatDate,
  getApplication,
  listApplications,
} from "../../../lib/applications.ts";

export function generateStaticParams() {
  return listApplications().map((a) => ({ id: a.reference }));
}

export default async function ApplicationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const a = getApplication(id);
  if (!a) notFound();

  const rows: [string, string][] = [
    ["Organisation", a.organisation],
    ["Project", a.projectTitle],
    ["Amount requested", formatAmount(a.amountRequested)],
    ["Submitted", formatDate(a.submittedOn)],
    ["Status", STATUS_LABELS[a.status]],
    ["Contact email", a.contactEmail],
    ["Contact phone", a.contactPhone],
  ];

  return (
    <>
      <Link href="/" className="govuk-back-link">
        Back
      </Link>
      <span className="govuk-caption-l">Application</span>
      <h1 className="govuk-heading-l">{a.reference}</h1>
      <dl className="govuk-summary-list">
        {rows.map(([key, value]) => (
          <div key={key} className="govuk-summary-list__row">
            <dt className="govuk-summary-list__key">{key}</dt>
            <dd className="govuk-summary-list__value">{value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}
