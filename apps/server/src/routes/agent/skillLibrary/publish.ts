import { skillLibrarySchemas } from "@/agent/skills/library";
import { skillLibraryRoute } from "@/lib/skillLibraryRoute";

export default skillLibraryRoute(skillLibrarySchemas.publish, (library, input) => library.publish(input));
