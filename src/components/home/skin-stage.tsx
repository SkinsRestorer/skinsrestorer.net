import { Image } from "@/components/image";
import { useT } from "@/lib/i18n-react";
import styles from "./minecraft.module.css";

// Original in-game captures from https://modrinth.com/plugin/skinsrestorer/gallery
export function SkinStage() {
  const t = useT();
  return (
    <figure className={styles["stage"]}>
      <div
        className={`${styles["scene"]} overflow-hidden rounded-xl border shadow-md`}
      >
        <Image
          src="/assets/player-skin.png"
          alt={t("home.minecraftCharacterWearingSelectedSkin")}
          priority
          layout="fullWidth"
        />
      </div>
      <div
        className={`${styles["menu"]} overflow-hidden rounded-lg border-4 border-background shadow-xl`}
      >
        <Image
          src="/assets/skins-menu.png"
          alt={t("home.skinsMenuPreview")}
          priority
          layout="fullWidth"
        />
      </div>
    </figure>
  );
}
