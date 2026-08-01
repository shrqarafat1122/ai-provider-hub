// Request logging via morgan. Access lines go to stdout (captured by PM2) and
// are mirrored to logs/access.log.
import morgan from "morgan";
import { getConfig } from "../config/index.js";
import { openLogFile } from "../utils/logger.js";

export function requestLogger() {
  const config = getConfig();
  const fileStream = openLogFile("access.log");

  if (!fileStream) {
    return morgan(config.morganFormat);
  }

  const stream = {
    write: (line: string) => {
      process.stdout.write(line);
      fileStream.write(line);
    },
  };
  return morgan(config.morganFormat, { stream });
}
