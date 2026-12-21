package expo.modules.video

import android.app.Activity
import android.os.Bundle
import androidx.media3.ui.PlayerView

@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
class ReaderPlaybackTestActivity : Activity() {
  lateinit var playerView: PlayerView
  override fun onCreate(state: Bundle?) {
    super.onCreate(state)
    playerView = layoutInflater.inflate(R.layout.texture_player_view, null) as PlayerView
    playerView.applyReaderControls(false)
    setContentView(playerView)
  }
}
