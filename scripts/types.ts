export interface ApiCallContext {
  file: string;
  line: number;
  endLine?: number;
  expression: string;
  method?: string;
  url?: string;
  imports: Record<string, string>;
  snippet?: string; // Stores only the relevant code block, not the full file
  typeAnnotations?: string[]; // Extracted TS types from AST
  paramsRaw?: string[]; // Raw AST strings of arguments passed to the API call
}

export interface ParamMeta {
  name: string;
  type: string;
  location: 'path' | 'body' | 'query';
  description: string;
}

export interface ApiSpec {
  method: string;
  url: string;
  headers: Record<string, string>;
  data_schema?: any;
  auth_info?: {
    token_source: string;
    login_endpoint_hint: string;
  };
}

export interface SymbolTable {
  baseUrl: string;
  constants: Record<string, any>;
  types: Record<string, string>;
  enums: Record<string, string[]>;
}

export interface ApiMap {
  globalConfig: {
    baseUrl?: string;
    authStrategy?: string;
  };
  endpoints: ApiCallContext[];
}
