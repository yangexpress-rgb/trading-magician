import { SETUP_DATASETS, SETUP_JOBS } from '@tm/domain';
import Link from 'next/link';

/**
 * Marks that link a Patterns page to the rows of Patterns › Setup it depends on (N911, spec v1
 * §5 v2): each opens Setup at that job or data set. Names come from the registry.
 */
export function SetupLinks({
  jobs = [],
  data = [],
}: {
  jobs?: readonly string[];
  data?: readonly string[];
}) {
  const items = [
    ...jobs.flatMap((id) => {
      const j = SETUP_JOBS.find((x) => x.id === id);
      return j ? [{ id, name: j.name, anchor: `job-${id}` }] : [];
    }),
    ...data.flatMap((id) => {
      const d = SETUP_DATASETS.find((x) => x.id === id);
      return d ? [{ id, name: d.name, anchor: `data-${id}` }] : [];
    }),
  ];
  if (!items.length) return null;
  return (
    <p className="text-xs text-ink-muted" data-testid="setup-links">
      Depends on:{' '}
      {items.map((x, i) => (
        <span key={x.id}>
          {i > 0 && ' · '}
          <Link
            href={`/pattern-lab/setup?focus=${encodeURIComponent(x.id)}#${x.anchor}`}
            className="text-accent hover:underline"
          >
            {x.name}
          </Link>
        </span>
      ))}
    </p>
  );
}
