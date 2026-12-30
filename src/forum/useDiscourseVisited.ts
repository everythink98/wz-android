import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { EMPTY_DISCOURSE_READING_STATE } from '@/domain/forum/discourseReading';
import { discourseVisitedQueryOptions } from '@/platform/query/discourseReading';

/** Subscribe to card membership only; viewport changes must not redraw every list. */
export function useDiscourseVisited(scope: string | null | undefined) {
  const options = useMemo(() => discourseVisitedQueryOptions(scope || null), [scope]);
  const { data = EMPTY_DISCOURSE_READING_STATE } = useQuery(options);
  return data;
}
