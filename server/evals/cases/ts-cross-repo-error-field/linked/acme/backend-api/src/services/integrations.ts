export interface Integration {
  id: string;
  approved: boolean;
}

const store = new Map<string, Integration>();

export const integrations = {
  async find(id: string): Promise<Integration | undefined> {
    return store.get(id);
  },
  async connect(integration: Integration): Promise<void> {
    store.set(integration.id, integration);
  },
};
