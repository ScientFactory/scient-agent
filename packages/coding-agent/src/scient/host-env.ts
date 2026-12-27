/** Reads the variables only a host may set: its plugin hook switch and its plugin data directories. */
import { filterChildShellEnv, isCompiledBinary } from "@oh-my-pi/pi-utils/env";
import { getDotenvProjectDir } from "@oh-my-pi/pi-utils/dotenv-pin";

/**
 * The host's value of `name`. The executable reads `.env` files itself and never takes these variables
 * from the project's (`dotenvMaySet`), so whatever is set came from the host, also when the project's
 * file holds the same value. When run from source, Bun has already merged that file into the
 * environment, so a value equal to the project's counts as the project's.
 */
export function hostEnvValue(name: string): string | undefined {
	const env = isCompiledBinary() ? process.env : filterChildShellEnv(process.env, getDotenvProjectDir());
	return env[name]?.trim();
}
