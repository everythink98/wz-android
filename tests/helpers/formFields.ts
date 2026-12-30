// Field order is immaterial. Repeated values (e.g. vote options) retain their order and multiplicity.
export function formFields(body: unknown) {
  if (typeof body !== 'string') throw new Error('Expected a URL-encoded form');
  const fields = new URLSearchParams(body);
  return Object.fromEntries(
    Array.from(new Set(fields.keys()), (key) => {
      const values = fields.getAll(key);
      return [key, values.length === 1 ? values[0] : values];
    })
  );
}
