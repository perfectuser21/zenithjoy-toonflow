import { skillLibrarySchemas } from "@/agent/skills/library";
import { skillLibraryRoute } from "@/lib/skillLibraryRoute";

export default skillLibraryRoute(skillLibrarySchemas.load, (library, input) => library.load(input));
