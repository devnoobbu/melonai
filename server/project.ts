import { currentProject, hasProject } from './db';
import { getProject, projectEnv } from './projects';

// The platform is Melon QA; the application each project tests is named in that project's .env (APP_NAME,
// APP_DESCRIPTION), else by the project's own name.
export const PLATFORM_NAME = 'Melon QA';

/** The application under test of the current project, e.g. "Acme Portal"; '' outside a project. */
export const appName = () => (hasProject() ? projectEnv(currentProject(), 'APP_NAME') || getProject(currentProject()).name : '');

/** For reports and file names: the application's name, else the platform's. */
export const projectName = () => appName() || PLATFORM_NAME;

/** For AI prompts: "Acme Portal" (a web application) / the application under test (a web application). */
export const appLabel = () => {
  const desc = (hasProject() && projectEnv(currentProject(), 'APP_DESCRIPTION')) || 'a web application';
  return `${appName() ? `"${appName()}"` : 'the application under test'} (${desc})`;
};
