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
