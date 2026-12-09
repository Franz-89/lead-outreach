/** Minimal Atlassian Document Format node; real helpers live elsewhere. */
export type Adf = { type: string; version?: number; content?: unknown[]; [key: string]: unknown };

export interface JiraIssue {
  key: string;
  id: string;
  fields: Record<string, unknown>;
}

export interface JiraSpace {
  key: string;
  name: string;
  id: string;
  /** Only set by getSpace: 'classic' is company-managed, 'next-gen' is team-managed. */
  style?: string;
  simplified?: boolean;
}

/** Screen ids of a screen scheme, per operation (any of them may be missing). */
export interface JiraScreenScheme {
  id: string;
  name: string;
  screens: { default?: number; create?: number; edit?: number; view?: number };
}

export interface JiraScreenTab {
  id: number;
  name: string;
}

export interface JiraUser {
  accountId: string;
  displayName: string;
}

export interface JiraFieldDefinition {
  name: string;
  description?: string;
  type: string;
  searcherKey?: string;
}

export interface JiraField {
  id: string;
  name: string;
  custom?: boolean;
  [key: string]: unknown;
}

export interface JiraFieldContext {
  id: string;
  name: string;
  isGlobalContext?: boolean;
}

export interface JiraFieldOption {
  id: string;
  value: string;
  disabled?: boolean;
}
