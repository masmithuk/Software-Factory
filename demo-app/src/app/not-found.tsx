import Link from "next/link";

export default function NotFound() {
  return (
    <>
      <h1 className="govuk-heading-l">Page not found</h1>
      <p className="govuk-body">
        <Link className="govuk-link" href="/">
          Go to the list of applications
        </Link>
      </p>
    </>
  );
}
