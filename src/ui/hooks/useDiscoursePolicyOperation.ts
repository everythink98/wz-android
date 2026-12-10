import { useState } from 'react';
import {
  createDiscoursePolicyOperation,
  policyRequestBusy,
  type PolicyOperationSnapshot
} from '@/domain/forum/discoursePolicyOperation';
import { useCommittedRef } from './useCommittedRef';

export function useDiscoursePolicyOperation(scope: string) {
  const policyScopeRef = useCommittedRef(scope);
  const [request, publish] = useState<PolicyOperationSnapshot>(null);
  const [policies] = useState(() =>
    createDiscoursePolicyOperation({ isCurrentScope: (current) => policyScopeRef.current === current, publish })
  );
  return { policies, policyScopeRef, policyBusy: policyRequestBusy(request) };
}
