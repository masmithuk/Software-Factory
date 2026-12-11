import { listApplications } from "../../../lib/applications.ts";

export function GET(): Response {
  return Response.json(listApplications());
}
