import { daysAgo, minutesAgo } from '../utils';

export function createFiles() {
  return [
    { id: 'file_1', name: 'Portfolio wireframes.pdf', kind: 'pdf', mimeType: 'application/pdf', size: 2_516_582, url: null, updatedAt: minutesAgo(120) },
    { id: 'file_2', name: 'Trip itinerary.docx', kind: 'doc', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 86_016, url: null, updatedAt: daysAgo(1) },
    { id: 'file_3', name: 'Budget 2026.xlsx', kind: 'sheet', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 122_880, url: null, updatedAt: daysAgo(4) },
    { id: 'file_4', name: 'Pitch deck.pptx', kind: 'slides', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', size: 5_347_738, url: null, updatedAt: daysAgo(11) },
    { id: 'file_5', name: 'Product demo.mp4', kind: 'video', mimeType: 'video/mp4', size: 76_546_048, url: null, updatedAt: daysAgo(21) },
  ];
}
