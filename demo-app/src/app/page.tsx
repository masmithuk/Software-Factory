import Link from "next/link";
import { STATUS_LABELS, formatAmount, formatDate, listApplications } from "../lib/applications.ts";

export default function HomePage() {
  const applications = listApplications();
  return (
    <>
      <h1 className="govuk-heading-xl">Grant applications</h1>
      <p className="govuk-body">{applications.length} applications</p>
      <table className="govuk-table">
        <caption className="govuk-table__caption govuk-visually-hidden">Grant applications</caption>
        <thead className="govuk-table__head">
          <tr className="govuk-table__row">
            <th scope="col" className="govuk-table__header">Reference</th>
            <th scope="col" className="govuk-table__header">Organisation</th>
            <th scope="col" className="govuk-table__header">Submitted</th>
            <th scope="col" className="govuk-table__header govuk-table__header--numeric">Amount</th>
            <th scope="col" className="govuk-table__header">Status</th>
          </tr>
        </thead>
        <tbody className="govuk-table__body">
          {applications.map((a) => (
            <tr key={a.reference} className="govuk-table__row">
              <td className="govuk-table__cell">
                <Link className="govuk-link" href={`/applications/${a.reference}`}>
                  {a.reference}
                </Link>
              </td>
              <td className="govuk-table__cell">{a.organisation}</td>
              <td className="govuk-table__cell">{formatDate(a.submittedOn)}</td>
              <td className="govuk-table__cell govuk-table__cell--numeric">{formatAmount(a.amountRequested)}</td>
              <td className="govuk-table__cell">
                <strong className="govuk-tag">{STATUS_LABELS[a.status]}</strong>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
