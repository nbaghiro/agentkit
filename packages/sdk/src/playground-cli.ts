import { demo, playground } from "./playground.ts";
const { origin } = await playground({ ...demo(), port: Number(process.env.PORT ?? 9413) });
process.stdout.write("Agentkit playground  " + origin + "\n");
