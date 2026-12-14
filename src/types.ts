export type Provider = 'api' | 'chatgpt' | 'local';
export interface Config {
  vault: string;
  timezone: string;
  weekStart: number; // ISO weekday 1..7
  include: string[];
  exclude: string[];
  dateFields: string[];
  filename: string; // auto, none, or YYYY-MM-DD style mask
  contentDate: boolean;
  mtime: boolean;
  txt: boolean;
  outputDir: string;
  naming: string; // {period} and {type}
  autoSave: boolean;
  wiki: boolean;
  provider: Provider;
  baseUrl: string;
  model: string;
  theme: string;
  template: string;
  maxChars: number;
}
export type Kind = 'today' | 'day' | 'week' | 'month' | 'year' | 'all';
export interface Period { kind: Kind; start: string; end: string; label: string }
export interface Note {
  path: string;
  date: string | null;
  dateSource: string;
  size: number;
  mtimeMs: number;
}
export interface Source extends Note { text: string }
export interface UI {
  interactive: boolean;
  log(text: string): void;
  confirm(message: string, initial?: boolean): Promise<boolean>;
  input(message: string, initial?: string): Promise<string>;
  password(message: string): Promise<string>;
  choose(message: string, choices: string[], initial?: number): Promise<number>;
}
export type Complete = (instructions: string, input: string) => Promise<string>;
