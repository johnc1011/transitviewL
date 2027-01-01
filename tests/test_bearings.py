import unittest
from static_data.bearings import bearing_for_shape
class BearingTest(unittest.TestCase):
    def test_nearest_point_and_last_point(self):
        self.assertAlmostEqual(bearing_for_shape(0,0,[(0,0),(0,1)]),90)
        self.assertAlmostEqual(bearing_for_shape(0,1,[(0,0),(0,1)]),90)
        self.assertIsNone(bearing_for_shape(0,0,[(0,0)]))
        self.assertAlmostEqual(bearing_for_shape(0,0,[(0,0),(0,0),(0,1)]),90)
