import { skillLibrarySchemas } from "@/agent/skills/library";
import { skillLibraryRoute } from "@/lib/skillLibraryRoute";

export default skillLibraryRoute(skillLibrarySchemas.save, (library, input) => library.save(input));
