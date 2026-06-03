
export interface DrillContext {
  clientEntityId: number;
  venueId?: number | null;
  categoryId?: number | null;
}

export class DrillSession {
  private context: DrillContext;

  constructor(clientEntityId: number, context?: DrillContext) {
    this.context = context ?? { clientEntityId };
  }

  getContext(): DrillContext {
    return this.context;
  }

  setVenue(venueId: number) {
    this.context.venueId = venueId;
    this.context.categoryId = null;
  }

  setCategory(categoryId: number) {
    this.context.categoryId = categoryId;
  }

  reset() {
    this.context = { clientEntityId: this.context.clientEntityId };
  }
}