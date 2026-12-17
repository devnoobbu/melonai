import { currentProject, hasProject } from './db';
import { getProject } from './projects';

// The platform is Melon QA; the application each project tests is the project itself (its name and description).
export const PLATFORM_NAME = 'Melon QA';

/** The application under test of the current project, e.g. "Acme Portal"; '' outside a project. */
export const appName = () => (hasProject() ? getProject(currentProject()).name : '');

/** For reports and file names: the application's name, else the platform's. */
export const projectName = () => appName() || PLATFORM_NAME;

/** For AI prompts: "Acme Portal" (a web application) / the application under test (a web application). */
export const appLabel = () => {
  const desc = (hasProject() && getProject(currentProject()).description) || 'a web application';
  return `${appName() ? `"${appName()}"` : 'the application under test'} (${desc})`;
};
