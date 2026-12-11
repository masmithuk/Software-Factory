import { getApplication } from "../../../../lib/applications.ts";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;
  const application = getApplication(id);
  if (!application) {
    return Response.json({ error: "Application not found" }, { status: 404 });
  }
  return Response.json(application);
}
