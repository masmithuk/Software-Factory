import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "Apply for a community grant (demo)",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="govuk-template govuk-template--rebranded">
      <head>
        {/* Served as a static file: Turbopack's CSS parser rejects an old IE hack in the compiled CSS. */}
        <link rel="stylesheet" href="/assets/govuk-frontend.min.css" />
      </head>
      <body className="govuk-template__body govuk-frontend-supported">
        <a href="#main-content" className="govuk-skip-link">
          Skip to main content
        </a>
        <header className="govuk-header" role="banner">
          <div className="govuk-header__container govuk-width-container">
            <span className="govuk-header__product-name">Apply for a community grant</span>
          </div>
        </header>
        <div className="govuk-width-container">
          <div className="govuk-phase-banner">
            <p className="govuk-phase-banner__content">
              <strong className="govuk-tag govuk-phase-banner__content__tag">Demo</strong>
              <span className="govuk-phase-banner__text">
                This is a demo service. All data is synthetic.
              </span>
            </p>
          </div>
          <main className="govuk-main-wrapper" id="main-content">
            {children}
          </main>
        </div>
        <footer className="govuk-footer">
          <div className="govuk-width-container">
            <p className="govuk-body-s">Software Factory demo app. Not a real service.</p>
          </div>
        </footer>
      </body>
    </html>
  );
}
