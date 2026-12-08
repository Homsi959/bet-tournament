import { BadRequestException, Controller, Get, Headers, Inject, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Tournament } from '../application/tournament';
import { isId } from '../domain/scoring';

@Controller('leaderboard')
export class LeaderboardController {
  private readonly log = new Logger(LeaderboardController.name);

  constructor(@Inject(Tournament) private readonly tournament: Tournament) {}

  @Get()
  async get(@Headers('x-player-id') playerId?: string) {
    if (playerId !== undefined && !isId(playerId)) throw new BadRequestException('Check the X-Player-Id header.');
    try {
      return await this.tournament.getLeaderboard(playerId);
    } catch (error) {
      this.log.error('Could not read the leaderboard.', error instanceof Error ? error.stack : undefined);
      throw new ServiceUnavailableException('The leaderboard is down. Try again later.');
    }
  }
}
