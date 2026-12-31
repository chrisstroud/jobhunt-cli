import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { JobHuntClient, JobHuntError } from '../../client/src/index.ts';
import { createInput, deleteInput, readInput, transcriptInput, updateInput } from '../../client/src/interview-record-contracts.ts';
import { inputJSON } from './input.ts';

/** Two 100,000-character parts, even if every character is escaped or four bytes long. */
const TRANSCRIPT_FILE_LIMIT = 2 * 1024 * 1024;
export const interviewRecordOptions: Record<string, string[]> = {
  'interviews records': ['page', 'application-id'], 'interviews get': ['expected-application-id'],
  'interviews create': ['file'], 'interviews update': ['file'], 'interviews delete': ['file', 'confirm'],
  'interviews transcript-save': ['file', 'request-id'],
};
export const interviewRecordTargets = new Set(['interviews get', 'interviews transcript-save']);
export async function interviewRecordCommand(command: string, target: string | undefined,
  options: Record<string, string | boolean | undefined>, client: JobHuntClient, stdin: Readable) {
  if (command === 'interviews get') return client.getInterviewRecord({ interview_id: target!,
    ...(options['expected-application-id'] !== undefined ? { expected_application_id: options['expected-application-id'] as string } : {}) });
  if (command === 'interviews records') {
    if (options.page !== undefined && (typeof options.page !== 'string' || !/^\d+$/u.test(options.page))) throw new JobHuntError('invalid_input');
    return client.listInterviewRecords({ ...(options.page !== undefined ? { page: Number(options.page) } : {}),
      ...(options['application-id'] !== undefined ? { application_id: options['application-id'] as string } : {}) });
  }
  if (command === 'interviews transcript-save') {
    // Check the id, then the file, before any request; errors never carry transcript text or paths.
    const { interview_id } = readInput({ interview_id: target });
    const transcript = transcriptInput(await inputJSON(options.file as string | undefined, stdin, TRANSCRIPT_FILE_LIMIT));
    const request_id = (options['request-id'] as string | undefined) ?? randomUUID();
    const current = await client.getInterviewRecord({ interview_id });
    if (!current.data) return current;
    return client.updateInterviewRecord(updateInput({ request_id, interview_id, application_id: current.data.application_id,
      expected_revision: current.data.revision, expected_fingerprint: current.data.fingerprint, fields: { transcript } }));
  }
  const value = await inputJSON(options.file as string | undefined, stdin, 512 * 1024);
  if (command === 'interviews create') return client.createInterviewRecord(createInput(value));
  if (command === 'interviews update') return client.updateInterviewRecord(updateInput(value));
  const intent = deleteInput(value);
  if (options.confirm !== intent.interview_id) throw new JobHuntError('confirmation_required');
  return client.deleteInterviewRecord(intent);
}
