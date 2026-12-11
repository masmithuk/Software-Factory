// Seeded generator for the synthetic fixtures. Same seed and count give byte-identical output,
// so evals are repeatable. Contact details are built only from reserved ranges so they can't
// belong to anyone: example.com emails and Ofcom drama phone numbers. No person names,
// postcodes or vehicle registrations are generated.
import { Faker, en, en_GB } from "@faker-js/faker";
import { STATUSES, type Application } from "./types.ts";

export const SEED = 18;
export const COUNT = 25;
const REF_DATE = "2026-11-30T00:00:00.000Z";
const FROM = "2026-01-01T00:00:00.000Z";

export function generateApplications(seed = SEED, count = COUNT): Application[] {
  const faker = new Faker({ locale: [en_GB, en] });
  faker.seed(seed);
  faker.setDefaultRefDate(REF_DATE);

  return Array.from({ length: count }, (_, i) => {
    const reference = `CG-2026-${String(i + 1).padStart(4, "0")}`;
    return {
      reference,
      organisation: `${faker.company.name()} Community Trust`,
      projectTitle: `${faker.company.catchPhrase()}`,
      amountRequested: faker.number.int({ min: 5, max: 250 }) * 100,
      status: faker.helpers.arrayElement(STATUSES),
      submittedOn: faker.date.between({ from: FROM, to: REF_DATE }).toISOString().slice(0, 10),
      contactEmail: `contact-${reference.toLowerCase()}@example.com`,
      contactPhone: `07700 900${String(faker.number.int({ min: 0, max: 999 })).padStart(3, "0")}`,
    };
  });
}
