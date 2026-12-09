interface MinioPolicyStatement {
  Effect?: string;
  Principal?: string | { AWS?: string | string[] };
  Action?: string | string[];
}

export function bucketPolicyAllowsAnonymousRead(policy: string): boolean {
  if (!policy.trim()) return false;
  const parsed = JSON.parse(policy) as { Statement?: MinioPolicyStatement | MinioPolicyStatement[] };
  const statements = Array.isArray(parsed.Statement)
    ? parsed.Statement
    : parsed.Statement
      ? [parsed.Statement]
      : [];

  return statements.some((statement) => {
    const principal = statement.Principal;
    const anonymousPrincipal =
      principal === '*' ||
      (typeof principal === 'object' &&
        principal !== null &&
        (principal.AWS === '*' ||
          (Array.isArray(principal.AWS) && principal.AWS.includes('*'))));
    const actions = Array.isArray(statement.Action)
      ? statement.Action
      : statement.Action
        ? [statement.Action]
        : [];
    return (
      statement.Effect?.toLowerCase() === 'allow' &&
      anonymousPrincipal &&
      actions.some((action) => ['s3:getobject', 's3:*', '*'].includes(action.toLowerCase()))
    );
  });
}
