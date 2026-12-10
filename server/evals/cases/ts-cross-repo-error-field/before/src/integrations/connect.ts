import axios from "axios";

export async function connectIntegration(id: string): Promise<"connected" | "failed"> {
  try {
    await axios.post(`/api/integrations/${id}/connect`);
    return "connected";
  } catch {
    return "failed";
  }
}
