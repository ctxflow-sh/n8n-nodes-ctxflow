/** Configuration of the suite, read from the environment. */

/** Read a required environment variable. */
export function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`Missing environment variable ${name} (see tests/README.md)`);
  }
  return value;
}

export interface CtxflowConfig {
  url: string;
  ingestKey: string;
  readKey: string;
  environmentId: string;
}

export function ctxflowConfig(): CtxflowConfig {
  return {
    url: required('CTXFLOW_TEST_URL').replace(/\/+$/, ''),
    ingestKey: required('CTXFLOW_TEST_INGEST_KEY'),
    readKey: required('CTXFLOW_TEST_READ_KEY'),
    environmentId: required('CTXFLOW_TEST_ENVIRONMENT_ID'),
  };
}
