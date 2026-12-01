// Sample files, only loaded when VITE_MOCK_SEED=true
import { daysAgo, minutesAgo } from '../utils';

export function createFiles() {
  return [
    { id: 'file_1', name: 'idor-invoices-report.pdf', kind: 'pdf', mimeType: 'application/pdf', size: 482_516, url: null, updatedAt: minutesAgo(120) },
    { id: 'file_2', name: 'acme-subdomains.txt', kind: 'file', mimeType: 'text/plain', size: 4_096, url: null, updatedAt: daysAgo(1) },
    { id: 'file_3', name: 'poc-recording.mp4', kind: 'video', mimeType: 'video/mp4', size: 18_546_048, url: null, updatedAt: daysAgo(4) },
  ];
}
