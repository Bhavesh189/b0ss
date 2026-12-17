/*
  Per-user B0SS avatar (Cycle 22). The name is always B0SS; only the
  avatar changes. Image bytes are owner-only, so they are fetched as
  blobs with the session header and shown via object URLs.
*/
export function createAvatarApi(http) {
  return {
    get: () => http.get('/avatar'),
    optionsFromDescription: (description) => http.post('/avatar/options', { description }),
    regenerate: () => http.post('/avatar/options', { regenerate: true }),
    optionsFromUpload: (file, description) => {
      const form = new FormData();
      form.append('image', file);
      if (description) form.append('description', description);
      return http.upload('/avatar/options', form);
    },
    pick: (optionId) => http.post('/avatar/pick', { optionId }),
    reset: () => http.post('/avatar/reset', {}),
    // imageUrl from the state view, e.g. /avatar/image?v=<hash>
    imageBlob: (imageUrl) => http.download(imageUrl),
  };
}
