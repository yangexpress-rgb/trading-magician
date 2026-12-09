import 'server-only';
import { CLIENT_HEADER, DISPLAY_HEADER, runSurfaceOf, type RunSurfaceDetail } from '@tm/domain';

/** The surface one request came through (N672): the app's pages, its installed app, or another client. */
export function requestSurface(request: Request): RunSurfaceDetail {
  return runSurfaceOf({
    userAgent: request.headers.get('user-agent'),
    client: request.headers.get(CLIENT_HEADER),
    display: request.headers.get(DISPLAY_HEADER),
  });
}
