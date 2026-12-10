import axios from "axios";

export async function connectIntegration(id: string): Promise<"connected" | "pending_approval" | "failed"> {
  try {
    await axios.post(`/api/integrations/${id}/connect`);
    return "connected";
  } catch (error) {
    const isNotApproved = axios.isAxiosError(error) && error.response?.data?.error === "INTEGRATION_NOT_APPROVED";
    if (isNotApproved) return "pending_approval";
    return "failed";
  }
}
