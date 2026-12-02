import { lazy } from 'react';
import { importWithRecovery } from './chunkReload';

/** Drop-in for React.lazy that survives deploys (see chunkReload.js). */
export const lazyWithReload = (factory) => lazy(() => importWithRecovery(factory));
