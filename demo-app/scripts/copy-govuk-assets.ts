// Copies GOV.UK Frontend's compiled CSS, fonts and images to public/assets, where the CSS expects them.
import { copyFileSync, cpSync } from "node:fs";

cpSync(
  new URL("../node_modules/govuk-frontend/dist/govuk/assets", import.meta.url),
  new URL("../public/assets", import.meta.url),
  { recursive: true },
);
copyFileSync(
  new URL("../node_modules/govuk-frontend/dist/govuk/govuk-frontend.min.css", import.meta.url),
  new URL("../public/assets/govuk-frontend.min.css", import.meta.url),
);
